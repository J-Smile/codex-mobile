use super::*;

pub(super) fn migrate(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS github_accounts (
            github_id TEXT PRIMARY KEY,
            account_id TEXT NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
            login TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS session_clients (
            key BLOB PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE,
            client_id TEXT NOT NULL,
            label TEXT NOT NULL,
            created INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS session_clients_by_client ON session_clients(client_id);
         INSERT OR IGNORE INTO session_clients(key, client_id, label, created)
            SELECT key, lower(hex(randomblob(16))), '已有浏览器', expires - 2592000 FROM sessions;",
    )
}

impl Accounts {
    pub(crate) fn github_login(
        &self,
        github_id: &str,
        login: &str,
        link: Option<SessionKey>,
        key: SessionKey,
        previous: Option<SessionKey>,
    ) -> rusqlite::Result<Option<Account>> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let linked: Option<String> = tx
            .query_row(
                "SELECT account_id FROM github_accounts WHERE github_id = ?1",
                [github_id],
                |r| r.get(0),
            )
            .optional()?;
        let owner = if let Some(session) = link {
            let current: Option<String> = tx
                .query_row(
                    "SELECT account_id FROM sessions WHERE key = ?1 AND expires > unixepoch()",
                    [session],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(current) = current else {
                return Ok(None);
            };
            let other: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM github_accounts WHERE account_id = ?1 AND github_id != ?2)",
                params![current, github_id], |r| r.get(0),
            )?;
            if other || linked.as_ref().is_some_and(|id| id != &current) {
                return Ok(None);
            }
            current
        } else if let Some(owner) = linked {
            owner
        } else {
            let id = Uuid::new_v4().simple().to_string();
            let name = format!(
                "{} · GitHub {}",
                login.chars().take(24).collect::<String>(),
                github_id
            );
            tx.execute(
                "INSERT INTO accounts(id, name, login_key, desktop_key) VALUES (?1, ?2, ?3, ?4)",
                params![id, name, digest(&random_key()), digest(&random_key())],
            )?;
            id
        };
        tx.execute(
            "INSERT INTO github_accounts(github_id, account_id, login) VALUES (?1, ?2, ?3)
             ON CONFLICT(github_id) DO UPDATE SET login = excluded.login",
            params![github_id, owner, login],
        )?;
        let account = tx.query_row(
            "SELECT id, name FROM accounts WHERE id = ?1",
            [&owner],
            |r| {
                Ok(Account {
                    id: r.get(0)?,
                    name: r.get(1)?,
                })
            },
        )?;
        let client: Option<(String, String)> = tx.query_row(
            "SELECT c.client_id, c.label FROM session_clients c JOIN sessions s ON s.key = c.key WHERE c.key = ?1 AND s.account_id = ?2",
            params![previous, owner], |r| Ok((r.get(0)?, r.get(1)?)),
        ).optional()?;
        issue_session(&tx, &owner, key, previous)?;
        if let Some((client, label)) = client {
            tx.execute(
                "UPDATE session_clients SET client_id = ?2, label = ?3 WHERE key = ?1",
                params![key, client, label],
            )?;
        }
        tx.commit()?;
        Ok(Some(account))
    }

    pub(crate) fn transfer_session(
        &self,
        source: SessionKey,
        key: SessionKey,
        previous: Option<SessionKey>,
    ) -> rusqlite::Result<Option<Account>> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let source: Option<(Account, String, String)> = tx.query_row(
            "SELECT a.id, a.name, c.client_id, c.label FROM sessions s JOIN accounts a ON a.id = s.account_id
             JOIN session_clients c ON c.key = s.key WHERE s.key = ?1 AND s.expires > unixepoch()", [source], |r| {
                Ok((Account { id: r.get(0)?, name: r.get(1)? }, r.get(2)?, r.get(3)?))
            },
        ).optional()?;
        let Some((account, client, label)) = source else {
            return Ok(None);
        };
        issue_session(&tx, &account.id, key, previous)?;
        tx.execute(
            "UPDATE session_clients SET client_id = ?2, label = ?3 WHERE key = ?1",
            params![key, client, label],
        )?;
        tx.commit()?;
        Ok(Some(account))
    }

    pub(crate) fn login_details(
        &self,
        owner: &str,
        current: SessionKey,
    ) -> rusqlite::Result<serde_json::Value> {
        let db = self.0.lock().unwrap();
        let github: Option<String> = db
            .query_row(
                "SELECT login FROM github_accounts WHERE account_id = ?1",
                [owner],
                |r| r.get(0),
            )
            .optional()?;
        let mut query = db.prepare(
            "SELECT c.client_id, c.label, min(c.created), max(s.expires),
             c.client_id = (SELECT client_id FROM session_clients WHERE key = ?2)
             FROM sessions s JOIN session_clients c ON c.key = s.key WHERE s.account_id = ?1 AND s.expires > unixepoch()
             GROUP BY c.client_id ORDER BY min(c.created) DESC",
        )?;
        let clients = query.query_map(params![owner, current], |r| Ok(serde_json::json!({
            "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "createdAt": r.get::<_, i64>(2)? * 1000,
            "expiresAt": r.get::<_, i64>(3)? * 1000, "current": r.get::<_, Option<bool>>(4)?.unwrap_or(false),
        })))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(serde_json::json!({ "github": github, "clients": clients }))
    }

    pub(crate) fn label_session(&self, key: SessionKey, label: &str) -> rusqlite::Result<()> {
        self.0.lock().unwrap().execute(
            "UPDATE session_clients SET label = ?2 WHERE key = ?1",
            params![key, label],
        )?;
        Ok(())
    }

    pub(crate) fn revoke_client(
        &self,
        owner: &str,
        client: &str,
    ) -> rusqlite::Result<Vec<SessionKey>> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let keys = tx.prepare("SELECT s.key FROM sessions s JOIN session_clients c ON c.key = s.key WHERE s.account_id = ?1 AND c.client_id = ?2")?
            .query_map(params![owner, client], |r| r.get(0))?.collect::<rusqlite::Result<Vec<SessionKey>>>()?;
        for key in &keys {
            tx.execute("DELETE FROM sessions WHERE key = ?1", [key])?;
        }
        tx.commit()?;
        Ok(keys)
    }

    pub(crate) fn logout_client(&self, key: SessionKey) -> rusqlite::Result<Vec<SessionKey>> {
        let client: Option<(String, String)> = self.0.lock().unwrap().query_row(
            "SELECT s.account_id, c.client_id FROM sessions s JOIN session_clients c ON c.key = s.key WHERE s.key = ?1", [key], |r| Ok((r.get(0)?, r.get(1)?)),
        ).optional()?;
        if let Some((owner, client)) = client {
            self.revoke_client(&owner, &client)
        } else {
            self.logout(key)?;
            Ok(vec![key])
        }
    }

    pub(crate) fn sign_in_desktop(
        &self,
        session: SessionKey,
        id: &str,
        name: &str,
        public_key: &str,
        credential: SessionKey,
    ) -> rusqlite::Result<Option<String>> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let owner: Option<String> = tx
            .query_row(
                "SELECT account_id FROM sessions WHERE key = ?1 AND expires > unixepoch()",
                [session],
                |r| r.get(0),
            )
            .optional()?;
        let Some(owner) = owner else { return Ok(None) };
        let belongs_elsewhere: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM desktops WHERE id = ?1 AND account_id != ?2)",
            params![id, owner],
            |r| r.get(0),
        )?;
        if belongs_elsewhere {
            return Ok(None);
        }
        tx.execute("INSERT INTO desktops(account_id, id, name) VALUES (?1, ?2, ?3) ON CONFLICT(account_id, id) DO UPDATE SET name = excluded.name", params![owner, id, name])?;
        tx.execute("INSERT INTO desktop_credentials(key, account_id, desktop_id) VALUES (?1, ?2, ?3) ON CONFLICT(account_id, desktop_id) DO UPDATE SET key = excluded.key", params![credential, owner, id])?;
        tx.execute("INSERT INTO device_access(account_id, desktop_id, public_key) VALUES (?1, ?2, ?3) ON CONFLICT(account_id, desktop_id) DO UPDATE SET public_key = excluded.public_key", params![owner, id, public_key])?;
        tx.execute(
            "DELETE FROM removed_desktops WHERE account_id = ?1 AND desktop_id = ?2",
            params![owner, id],
        )?;
        tx.commit()?;
        Ok(Some(owner))
    }

    pub(crate) fn sign_out_desktop(
        &self,
        owner: &str,
        id: &str,
    ) -> rusqlite::Result<Vec<SessionKey>> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let keys = tx
            .prepare("SELECT key FROM device_sessions WHERE account_id = ?1 AND desktop_id = ?2")?
            .query_map(params![owner, id], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<SessionKey>>>()?;
        tx.execute(
            "DELETE FROM device_sessions WHERE account_id = ?1 AND desktop_id = ?2",
            params![owner, id],
        )?;
        tx.execute(
            "DELETE FROM desktop_credentials WHERE account_id = ?1 AND desktop_id = ?2",
            params![owner, id],
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO removed_desktops(account_id, desktop_id) VALUES (?1, ?2)",
            params![owner, id],
        )?;
        tx.commit()?;
        Ok(keys)
    }
}
