use std::time::Duration;

const REGISTRY_URL: &str = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;

#[tauri::command]
pub async fn fetch_acp_registry() -> Result<serde_json::Value, String> {
    // The updater uses the same ring-backed TLS configuration.
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|err| err.to_string())?;
    let mut response = client
        .get(REGISTRY_URL)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|err| err.to_string())?;

    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|err| err.to_string())? {
        if chunk.len() > MAX_RESPONSE_BYTES - body.len() {
            return Err("ACP Registry response is too large".into());
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|err| err.to_string())
}
