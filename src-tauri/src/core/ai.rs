//! Calls to the AI providers. The key is added here, so it never has to be
//! sent to the webview; the conversation and the reply pass through as text.

use std::error::Error as _;
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::AppError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AiProvider {
    Claude,
    Gemini,
}

impl AiProvider {
    /// Name in the credential store.
    pub fn id(self) -> &'static str {
        match self {
            AiProvider::Claude => "claude",
            AiProvider::Gemini => "gemini",
        }
    }

    fn base(self) -> &'static str {
        match self {
            AiProvider::Claude => "https://api.anthropic.com",
            AiProvider::Gemini => "https://generativelanguage.googleapis.com",
        }
    }
}

#[derive(Debug, Serialize)]
pub struct AiReply {
    pub status: u16,
    pub body: String,
}

fn client() -> reqwest::ClientBuilder {
    // The updater does the same; whoever comes second changes nothing.
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        // Long answers with thinking take minutes.
        .timeout(Duration::from_secs(600))
        // A redirect would carry the key to another address.
        .redirect(reqwest::redirect::Policy::none())
}

/// Path and headers of a request.
fn target(provider: AiProvider, model: &str, key: &str) -> Result<(String, HeaderMap), AppError> {
    let mut secret = HeaderValue::from_str(key.trim())
        .map_err(|_| AppError::Config("the saved API key has characters that a key cannot have".into()))?;
    secret.set_sensitive(true);
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    let path = match provider {
        AiProvider::Claude => {
            headers.insert("x-api-key", secret);
            headers.insert("anthropic-version", HeaderValue::from_static("2023-06-01"));
            "/v1/messages".to_string()
        }
        AiProvider::Gemini => {
            // The model is part of the path here.
            if model.is_empty() || !model.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)) {
                return Err(AppError::Config(format!("'{model}' is not a model name")));
            }
            headers.insert("x-goog-api-key", secret);
            format!("/v1beta/models/{model}:generateContent")
        }
    };
    Ok((path, headers))
}

async fn send(
    client: reqwest::Client,
    base: &str,
    (path, headers): (String, HeaderMap),
    body: &Value,
) -> Result<AiReply, AppError> {
    let failed = |e: reqwest::Error| {
        // The cause (DNS, certificate, timeout) is in the chain, not in the message.
        let e = e.without_url();
        let mut msg = format!("could not reach the AI provider: {e}");
        let mut cause = e.source();
        while let Some(c) = cause {
            msg.push_str(&format!(": {c}"));
            cause = c.source();
        }
        AppError::Driver(msg)
    };
    let res = client
        .post(format!("{base}{path}"))
        .headers(headers)
        .body(serde_json::to_vec(body)?)
        .send()
        .await
        .map_err(failed)?;
    let status = res.status().as_u16();
    let body = res.bytes().await.map_err(failed)?;
    Ok(AiReply { status, body: String::from_utf8_lossy(&body).into_owned() })
}

pub async fn ask(provider: AiProvider, model: &str, key: &str, body: &Value) -> Result<AiReply, AppError> {
    let client = client().build().map_err(|e| AppError::Internal(format!("HTTP client: {e}")))?;
    send(client, provider.base(), target(provider, model, key)?, body).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// Answers one request with `reply` and returns what was received.
    async fn once(reply: &'static str) -> (String, tokio::task::JoinHandle<String>) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let job = tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut got = Vec::new();
            let mut buf = [0u8; 4096];
            while !got.ends_with(b"}") {
                let n = s.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                got.extend_from_slice(&buf[..n]);
            }
            s.write_all(reply.as_bytes()).await.unwrap();
            String::from_utf8(got).unwrap()
        });
        (base, job)
    }

    fn local() -> reqwest::Client {
        client().no_proxy().build().unwrap()
    }

    #[tokio::test]
    async fn the_key_goes_in_the_header_of_its_provider() {
        let key = uuid::Uuid::new_v4().to_string();
        let ok = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}";
        for (p, path, header) in [
            (AiProvider::Claude, "POST /v1/messages ", "x-api-key"),
            (AiProvider::Gemini, "POST /v1beta/models/m-1.5:generateContent ", "x-goog-api-key"),
        ] {
            let (base, got) = once(ok).await;
            let to = target(p, "m-1.5", &format!(" {key}\n")).unwrap();
            let r = send(local(), &base, to, &serde_json::json!({"a": 1})).await.unwrap();
            assert_eq!((r.status, r.body.as_str()), (200, "{}"));
            let got = got.await.unwrap();
            assert!(got.starts_with(path), "{got}");
            assert!(got.contains(&format!("{header}: {key}\r\n")) && got.ends_with("{\"a\":1}"), "{got}");
        }
    }

    #[tokio::test]
    async fn a_refusal_is_passed_on_and_a_redirect_is_not_followed() {
        let (base, _) = once("HTTP/1.1 401 Unauthorized\r\ncontent-length: 4\r\n\r\nnope").await;
        let r = send(local(), &base, target(AiProvider::Claude, "", "k").unwrap(), &serde_json::json!({})).await.unwrap();
        assert_eq!((r.status, r.body.as_str()), (401, "nope"));
        let (base, _) = once("HTTP/1.1 307 Moved\r\nlocation: http://127.0.0.1:1/\r\ncontent-length: 0\r\n\r\n").await;
        let r = send(local(), &base, target(AiProvider::Claude, "", "k").unwrap(), &serde_json::json!({})).await.unwrap();
        assert_eq!(r.status, 307);
    }

    #[tokio::test]
    async fn errors_say_why_without_the_key() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        drop(l);
        let key = uuid::Uuid::new_v4().to_string();
        let to = target(AiProvider::Claude, "", &key).unwrap();
        assert!(!format!("{:?}", to.1).contains(&key));
        let e = send(local(), &base, to, &serde_json::json!({})).await.unwrap_err().to_string();
        assert!(e.starts_with("could not reach the AI provider: ") && !e.contains(&key), "{e}");
        assert!(target(AiProvider::Gemini, "../x?y", "k").is_err());
        assert!(target(AiProvider::Claude, "", "a\nb").is_err());
    }
}
