use crate::{BridgeError, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{path::Path, sync::Mutex};

pub struct Operations {
    pub(crate) connection: Mutex<Connection>,
    _lock: std::fs::File,
}
/// 调用方定义目标冲突范围、未发出时的修改规则，以及允许落盘的回执。
#[derive(Clone, Copy)]
pub struct OperationKind {
    pub name: &'static str,
    pub exclusive_target: bool,
    pub editable_before_dispatch: bool,
    pub receipt: fn(&Value) -> Value,
}
pub enum Claim {
    Dispatch,
    Saved(Result<Value>),
}
impl Operations {
    pub fn open(directory: &Path) -> Result<Self> {
        std::fs::create_dir_all(directory)?;
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(directory.join("operations.lock"))?;
        lock.try_lock().map_err(|_| {
            BridgeError::unavailable("操作记录正在由另一手机服务使用，请先停止该服务。")
        })?;
        let connection = Connection::open(directory.join("operations.sqlite"))?;
        connection.busy_timeout(std::time::Duration::from_secs(2))?;
        connection.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS operations (
                owner TEXT NOT NULL, id TEXT NOT NULL, hash TEXT NOT NULL,
                instance TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL,
                phase TEXT NOT NULL, receipt TEXT, status INTEGER, closed INTEGER NOT NULL DEFAULT 0,
                updated INTEGER NOT NULL, PRIMARY KEY(owner,id));")?;
        let operations = Self {
            connection: Mutex::new(connection),
            _lock: lock,
        };
        operations.interrupted()?;
        Ok(operations)
    }
    pub fn claim(
        &self,
        owner: &str,
        id: &str,
        hash: &str,
        instance: &str,
        target: &str,
        kind: OperationKind,
    ) -> Result<Claim> {
        let mut connection = self.connection.lock().unwrap();
        let transaction = connection.transaction()?;
        let existing = transaction
            .query_row(
                "SELECT hash,phase,receipt,status,kind,target FROM operations WHERE owner=? AND id=?",
                params![owner, id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<u16>>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                    ))
                },
            )
            .optional()?;
        let retry =
            if let Some((previous, phase, receipt, status, previous_kind, previous_target)) =
                existing
            {
                if previous_kind != kind.name
                    || previous_target != target
                    || (previous != hash
                        && !(kind.editable_before_dispatch && phase == "not-dispatched"))
                {
                    return Err(BridgeError::new(409, "操作编号已用于不同内容。"));
                }
                if phase == "accepted" {
                    return Ok(Claim::Saved(Ok(serde_json::from_str(
                        receipt.as_deref().unwrap(),
                    )?)));
                }
                if phase == "cancelled" {
                    return Err(BridgeError::new(409, "这条排队消息已取消。").before_send());
                }
                if phase != "not-dispatched" {
                    let mut error = BridgeError::new(
                        status.unwrap_or(409),
                        "此前操作结果尚未确认，请先在桌面检查；不会重复执行。",
                    );
                    error.outcome = Some("unknown".into());
                    return Ok(Claim::Saved(Err(error)));
                }
                true
            } else {
                false
            };
        if kind.exclusive_target {
            let handled: bool = transaction.query_row("SELECT EXISTS(SELECT 1 FROM operations WHERE kind=? AND target=? AND owner<>? AND phase IN ('dispatching','unknown','accepted'))", params![kind.name,target,owner], |row| row.get(0))?;
            if handled {
                return Err(BridgeError::new(
                    409,
                    "这项操作已经提交，请等待聊天同步；不会重复发送。",
                )
                .before_send());
            }
        }
        let unresolved: bool = transaction.query_row("SELECT EXISTS(SELECT 1 FROM operations WHERE owner=? AND target=? AND phase IN ('dispatching','unknown') AND closed=0)", params![owner,target], |row| row.get(0))?;
        if unresolved {
            return Err(
                BridgeError::new(409, "该目标仍有未确认的操作，请先核对结果并结束等待。")
                    .before_send(),
            );
        }
        if retry {
            transaction.execute("UPDATE operations SET phase='dispatching',hash=?,instance=?,updated=?,closed=0 WHERE owner=? AND id=?",params![hash,instance,crate::now_ms(),owner,id])?;
        } else {
            transaction.execute("INSERT INTO operations(owner,id,hash,instance,target,kind,phase,updated) VALUES(?,?,?,?,?,?,'dispatching',?)",params![owner,id,hash,instance,target,kind.name,crate::now_ms()])?;
        }
        transaction.commit()?;
        Ok(Claim::Dispatch)
    }
    pub fn finish(
        &self,
        owner: &str,
        id: &str,
        kind: OperationKind,
        result: &Result<Value>,
    ) -> Result<()> {
        // 只保存必要的回执，不落提示词、附件或完整轮次内容。
        let (phase, receipt, status) = match result {
            Ok(value) => ("accepted", Some((kind.receipt)(value).to_string()), None),
            Err(error) if error.before_send => ("not-dispatched", None, Some(error.status)),
            Err(error) => ("unknown", None, Some(error.status)),
        };
        self.connection.lock().unwrap().execute(
            "UPDATE operations SET phase=?,receipt=?,status=?,updated=? WHERE owner=? AND id=?",
            params![phase, receipt, status, crate::now_ms(), owner, id],
        )?;
        Ok(())
    }
    pub(crate) fn take_queued_text(
        &self,
        owner: &str,
        id: &str,
        instance: &str,
        cancel: bool,
    ) -> Result<()> {
        let changed = self.connection.lock().unwrap().execute(
            "UPDATE operations SET phase=?,closed=?,receipt=NULL,updated=?
             WHERE owner=? AND id=? AND instance=? AND phase='accepted'
             AND json_extract(receipt,'$.bridgeQueue')=1",
            params![
                if cancel { "cancelled" } else { "dispatching" },
                cancel,
                crate::now_ms(),
                owner,
                id,
                instance
            ],
        )?;
        // 发送结果未知时只移除内存里的展示，账本仍需按原操作核对。
        if changed != 1 && !cancel {
            return Err(BridgeError::new(409, "消息已离开待执行队列，请重新核对。"));
        }
        Ok(())
    }
    pub(crate) fn check_channel_change(
        &self,
        ids: Option<&[String]>,
        include_creations: bool,
    ) -> Result<()> {
        let pending: bool = self.connection.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM operations WHERE closed=0 AND phase IN ('dispatching','unknown')
             AND (?1 IS NULL OR (?2 AND kind='create') OR target IN (SELECT value FROM json_each(?1))
               OR EXISTS(SELECT 1 FROM json_each(?1) WHERE instr(target, ':' || value || ':')>0)))",
            params![ids.map(|values| json!(values).to_string()), include_creations], |row| row.get(0))?;
        if pending {
            return Err(BridgeError::new(409, "正在核对投递结果，请稍后再试。"));
        }
        Ok(())
    }

    pub fn pending(&self, owner: &str) -> Result<Vec<Value>> {
        let connection = self.connection.lock().unwrap();
        let mut statement = connection.prepare("SELECT id,kind,target,phase,updated FROM operations WHERE owner=? AND phase IN ('dispatching','unknown') AND closed=0 ORDER BY updated")?;
        let rows = statement.query_map([owner], |row| Ok(json!({"id":row.get::<_,String>(0)?,"kind":row.get::<_,String>(1)?,"target":row.get::<_,String>(2)?,"phase":row.get::<_,String>(3)?,"updatedAt":row.get::<_,i64>(4)?})))?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }
    /// 仅按当前拥有者查询；没有记录不代表尚未投递。
    pub fn lookup(&self, owner: &str, ids: &[String]) -> Result<Vec<Value>> {
        let connection = self.connection.lock().unwrap();
        let mut statement = connection.prepare("SELECT kind,target,phase,receipt,closed,updated FROM operations WHERE owner=? AND id=?")?;
        ids.iter().map(|id| {
            let row = statement.query_row(params![owner, id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, Option<String>>(3)?, row.get::<_, bool>(4)?, row.get::<_, i64>(5)?))
            }).optional()?;
            match row {
                Some((kind, target, phase, receipt, closed, updated)) => {
                    let receipt: Option<Value> = receipt.map(|value| serde_json::from_str(&value)).transpose()?;
                    Ok(json!({"id":id,"kind":kind,"target":target,"phase":phase,"receipt":receipt,"closed":closed,"updatedAt":updated}))
                }
                None => Ok(json!({"id":id,"phase":"missing"})),
            }
        }).collect()
    }
    pub fn close_unknown(&self, owner: &str, id: &str) -> Result<()> {
        let changed = self.connection.lock().unwrap().execute("UPDATE operations SET closed=1 WHERE owner=? AND id=? AND phase='unknown' AND closed=0",params![owner,id])?;
        if changed != 1 {
            return Err(BridgeError::new(409, "该操作仍在处理中，或已结案。"));
        }
        Ok(())
    }
    pub fn interrupted(&self) -> Result<()> {
        let connection = self.connection.lock().unwrap();
        // 没有完成回执的投递不能在进程重启后恢复执行。
        connection.execute(
            "UPDATE operations SET phase='unknown' WHERE phase='dispatching'",
            [],
        )?;
        // 电脑代排的正文只驻留内存，退出时未派发的消息不能沿原编号重发。
        connection.execute(
            "UPDATE operations SET phase='cancelled',closed=1,receipt=NULL
             WHERE phase='accepted' AND kind='message' AND json_extract(receipt,'$.bridgeQueue')=1",
            [],
        )?;
        Ok(())
    }
    pub fn release(&self) -> Result<()> {
        self._lock.unlock()?;
        Ok(())
    }
}
