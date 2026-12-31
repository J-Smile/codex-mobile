use super::*;
#[derive(Serialize, Deserialize)]
pub(super) struct LoginAttempt {
    id: String,
    url: String,
    settings: Settings,
    credential: String,
    expires: i64,
}

pub(super) fn restore(directory: &Path) -> Result<Option<LoginAttempt>> {
    Ok(read_json_optional(&directory.join("relay-login.json"))?
        .filter(|value| !value.is_null())
        .map(serde_json::from_value::<LoginAttempt>)
        .transpose()?
        .filter(|attempt| attempt.expires > crate::now_ms()))
}

fn client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .timeout(link::CONNECT_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}

impl RemoteAccess {
    pub async fn begin_account_login(&self) -> Result<Value> {
        let mut pending = self.pending_login.lock().await;
        if let Some(attempt) = pending
            .as_ref()
            .filter(|attempt| attempt.expires > crate::now_ms())
        {
            return Ok(json!({ "url": attempt.url }));
        }
        let settings = self
            .settings
            .borrow()
            .clone()
            .ok_or_else(|| BridgeError::invalid("请先填写云连接地址。"))?;
        let identity = Identity::open(&self.directory)?;
        let credential = format!("cm_device_{}", random_token());
        let response = client()?
            .post(settings.http("/relay/auth/desktop"))
            .bearer_auth(&credential)
            .json(&json!({ "name": settings.name, "publicKey": identity.public }))
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(BridgeError::unavailable(
                "无法开始账号登录，请确认云端已更新。",
            ));
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Started {
            id: String,
            url: String,
            expires_in: u64,
        }
        let started: Started = response.json().await?;
        let url = Url::parse(&started.url).map_err(|_| BridgeError::invalid("登录地址无效。"))?;
        if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
            return Err(BridgeError::invalid("登录需要 HTTPS 地址。"));
        }
        let result = json!({ "url": started.url });
        let attempt = LoginAttempt {
            id: started.id,
            url: started.url,
            settings,
            credential,
            expires: crate::now_ms() + started.expires_in.min(300) as i64 * 1000,
        };
        write_private(
            &self.directory.join("relay-login.json"),
            &serde_json::to_vec(&attempt)?,
        )?;
        *pending = Some(attempt);
        Ok(result)
    }

    pub async fn poll_account_login(&self) -> Result<bool> {
        let mut pending = self.pending_login.lock().await;
        let attempt = pending
            .as_ref()
            .ok_or_else(|| BridgeError::invalid("当前没有待完成的登录。"))?;
        if attempt.expires <= crate::now_ms() {
            *pending = None;
            return Err(BridgeError::invalid("登录已过期，请重新登录。"));
        }
        let response = client()?
            .get(
                attempt
                    .settings
                    .http(&format!("/relay/auth/desktop/{}", attempt.id)),
            )
            .bearer_auth(&attempt.credential)
            .send()
            .await?;
        if response.status() == reqwest::StatusCode::GONE {
            *pending = None;
            return Err(BridgeError::invalid("登录已过期或取消，请重试。"));
        }
        if !response.status().is_success() {
            return Err(BridgeError::unavailable("暂时无法确认登录，请重试。"));
        }
        let result: Value = response.json().await?;
        if result["approved"] != true {
            return Ok(false);
        }
        let mut trust = self.trust.lock().await;
        let mut settings = self
            .settings
            .borrow()
            .clone()
            .filter(|settings| {
                settings.url == attempt.settings.url
                    && (settings.token == attempt.settings.token
                        || settings.token == attempt.credential)
            })
            .ok_or_else(|| BridgeError::invalid("云连接配置已变化，请取消后重新登录。"))?;
        settings.token = attempt.credential.clone();
        // 只替换本机云凭据，保留原配对存储归属和稳定电脑身份。
        write_private(
            &self.directory.join("relay-settings.json"),
            &serde_json::to_vec(&settings)?,
        )?;
        trust.ticket = None;
        trust.direct_pairing = None;
        self.settings.send_replace(Some(settings));
        write_private(&self.directory.join("relay-login.json"), b"null")?;
        *pending = None;
        Ok(true)
    }

    pub async fn cancel_account_login(&self) -> Result<()> {
        let mut pending = self.pending_login.lock().await;
        if let Some(attempt) = pending.as_ref() {
            let response = client()?
                .delete(
                    attempt
                        .settings
                        .http(&format!("/relay/auth/desktop/{}", attempt.id)),
                )
                .bearer_auth(&attempt.credential)
                .send()
                .await?;
            if response.status() == reqwest::StatusCode::CONFLICT {
                return Err(BridgeError::invalid("登录已确认，请等待客户端完成登录。"));
            }
            if !response.status().is_success() {
                return Err(BridgeError::unavailable("取消失败，请重试。"));
            }
        }
        write_private(&self.directory.join("relay-login.json"), b"null")?;
        *pending = None;
        Ok(())
    }

    pub async fn logout_account(&self) -> Result<()> {
        self.cancel_account_login().await?;
        let mut trust = self.trust.lock().await;
        let Some(mut settings) = self.settings.borrow().clone() else {
            return Ok(());
        };
        let id = Identity::open(&self.directory)?.id()?;
        let response = client()?
            .post(settings.http(&format!("/relay/desktop/{id}/logout")))
            .bearer_auth(&settings.token)
            .send()
            .await?;
        if !response.status().is_success() && response.status() != reqwest::StatusCode::FORBIDDEN {
            return Err(BridgeError::unavailable("退出失败，请检查云连接后重试。"));
        }
        settings.token = format!("cm_device_{}", random_token());
        write_private(
            &self.directory.join("relay-settings.json"),
            &serde_json::to_vec(&settings)?,
        )?;
        trust.ticket = None;
        trust.direct_pairing = None;
        trust.approval = None;
        self.settings.send_replace(Some(settings));
        Ok(())
    }
}
