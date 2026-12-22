// 「session id → 目前有效的 token」對應表，hook（HELM_EVENT_TOKEN）與 helm-ctl
// （HELM_CTL_TOKEN）共用。
//
// 每條 PTY／ACP 行程各有自己的一組 token，server 以 token 反查呼叫者是哪個
// session——呼叫者是誰由 token 決定，絕不接受請求自行宣稱。hook 原本全域只有
// 一組 token、session 由 query 決定，任何一個 PTY 裡的程式都能替別的 session
// 偽造 PermissionRequest（hook 來源的提示是權威、畫面掃描不覆寫），讓審批面板
// 顯示假的指令文字。
//
// 兩種用途各自一張表（各自一個 SessionTokens），所以其中一組外洩不會牽連另一組。
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use crate::hookserver::{generate_token, token_matches};

/// 內部是 Arc，clone 很便宜：listener 執行緒、spawn 指令與讀取執行緒各拿一份，
/// 指向同一張表。
#[derive(Clone, Default)]
pub struct SessionTokens {
    tokens: Arc<Mutex<HashMap<String, String>>>,
}

impl SessionTokens {
    /// 容忍 poisoning：持鎖執行緒 panic 不該讓之後所有驗證都失敗；表裡沒有需要
    /// 跨語句維護的不變量（理由同 pty.rs 的 lock_sessions）。
    fn lock(&self) -> MutexGuard<'_, HashMap<String, String>> {
        self.tokens.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 為 session 產生並登記一組新 token（取代該 id 原有的那組）。
    pub fn register(&self, session_id: &str) -> Result<String, String> {
        let token = generate_token()?;
        self.register_token(session_id, &token);
        Ok(token)
    }

    /// 登記一組事先產生好的 token（取代該 id 原有的那組）。給「子行程成功啟動後
    /// 才登記」的呼叫端用：spawn 失敗時舊行程的 token 仍然有效（見 acp.rs）。
    pub fn register_token(&self, session_id: &str, token: &str) {
        self.lock()
            .insert(session_id.to_string(), token.to_string());
    }

    /// 只有目前登記的 token 和傳入的相同時才移除。同一個 session id 重新 spawn
    /// 之後，舊行程的讀取執行緒才結束；若無條件移除，就會把新行程的 token 刪掉。
    pub fn unregister_if(&self, session_id: &str, token: &str) {
        let mut tokens = self.lock();
        if tokens.get(session_id).map(String::as_str) == Some(token) {
            tokens.remove(session_id);
        }
    }

    /// 由 token 反查 session id。session 數量很少，逐一做固定時間比較即可。
    pub fn session_for(&self, token: &str) -> Option<String> {
        self.lock()
            .iter()
            .find(|(_, expected)| token_matches(token, expected))
            .map(|(session_id, _)| session_id.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_each_token_to_its_own_session() {
        let tokens = SessionTokens::default();
        let a = tokens.register("a").unwrap();
        let b = tokens.register("b").unwrap();
        assert_ne!(a, b);
        assert_eq!(tokens.session_for(&a).as_deref(), Some("a"));
        assert_eq!(tokens.session_for(&b).as_deref(), Some("b"));
        assert_eq!(tokens.session_for("nope"), None);
        assert_eq!(tokens.session_for(""), None);
    }

    #[test]
    fn respawn_replaces_the_token_and_the_old_owner_cannot_remove_the_new_one() {
        let tokens = SessionTokens::default();
        let old = tokens.register("s").unwrap();
        let new = tokens.register("s").unwrap();
        assert_eq!(tokens.session_for(&old), None);
        // 舊行程的讀取執行緒晚一步結束：不能把新 token 刪掉。
        tokens.unregister_if("s", &old);
        assert_eq!(tokens.session_for(&new).as_deref(), Some("s"));
        tokens.unregister_if("s", &new);
        assert_eq!(tokens.session_for(&new), None);
    }

    #[test]
    fn clones_share_one_table() {
        let tokens = SessionTokens::default();
        let other = tokens.clone();
        tokens.register_token("s", "t0k3n");
        assert_eq!(other.session_for("t0k3n").as_deref(), Some("s"));
    }
}
