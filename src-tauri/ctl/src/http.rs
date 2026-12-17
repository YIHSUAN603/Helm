//! 最小的 HTTP/1.1 client，只做 `POST /ctl` 一件事（見 docs/scripting-design.md §11.2）。
//!
//! 不用 reqwest／ureq：對象永遠是 127.0.0.1 上的 Helm，不需要 TLS、重導或連線池，
//! 自己寫幾十行就夠，sidecar 也因此維持很小。回應的 body 三種框法都要處理
//! （`Content-Length`、`chunked`、讀到 EOF），因為 server 端用哪一種取決於
//! tiny_http 怎麼送，CLI 不應該假設。

use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

/// 回應大小上限。正常回應只有幾 KB；設上限是為了萬一連到的不是 Helm，
/// 也不會把記憶體吃光。
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

/// 傳輸層的失敗：連不上、讀寫失敗、逾時、回應不是合法的 HTTP。全部對應 exit 6。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransportError(pub String);

/// 組出完整的請求位元組。拆成純函式，方便測試 header 的內容。
pub fn build_request(port: u16, token: &str, body: &[u8]) -> Vec<u8> {
    let mut req = format!(
        "POST /ctl HTTP/1.1\r\n\
         Host: 127.0.0.1:{port}\r\n\
         X-Helm-Ctl-Token: {token}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\
         \r\n",
        body.len()
    )
    .into_bytes();
    req.extend_from_slice(body);
    req
}

fn find(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if from > haystack.len() {
        return None;
    }
    haystack[from..]
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|p| p + from)
}

fn err(msg: impl Into<String>) -> TransportError {
    TransportError(msg.into())
}

/// 解析 chunked body。回傳 `Ok(None)` 表示資料還沒收完。
fn parse_chunked(data: &[u8], eof: bool) -> Result<Option<Vec<u8>>, TransportError> {
    let mut body = Vec::new();
    let mut pos = 0;
    loop {
        let Some(line_end) = find(data, b"\r\n", pos) else {
            return incomplete(eof, "chunked response ended inside a chunk-size line");
        };
        let line = std::str::from_utf8(&data[pos..line_end])
            .map_err(|_| err("chunk size is not valid text"))?;
        // chunk extension（`;` 之後）規格允許但我們用不到，直接忽略。
        let size_text = line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16)
            .map_err(|_| err(format!("cannot parse chunk size: {size_text:?}")))?;
        pos = line_end + 2;
        if size == 0 {
            // 最後一個 chunk 之後還有 trailer 區段，以空行結束。Helm 不會送 trailer，
            // 但 server 送完 `0\r\n` 就關閉連線時也接受，免得因為少了結尾的空行而失敗。
            if data[pos..].starts_with(b"\r\n") || find(data, b"\r\n\r\n", pos).is_some() || eof {
                return Ok(Some(body));
            }
            return Ok(None);
        }
        if body.len() + size > MAX_RESPONSE_BYTES {
            return Err(err("response too large"));
        }
        if data.len() < pos + size + 2 {
            return incomplete(eof, "chunked response ended inside chunk data");
        }
        body.extend_from_slice(&data[pos..pos + size]);
        if &data[pos + size..pos + size + 2] != b"\r\n" {
            return Err(err("missing CRLF after chunk data"));
        }
        pos += size + 2;
    }
}

fn incomplete<T>(eof: bool, msg: &str) -> Result<Option<T>, TransportError> {
    if eof {
        Err(err(msg))
    } else {
        Ok(None)
    }
}

/// 嘗試從目前收到的位元組解析出完整回應。
///
/// - `Ok(Some(_))`：回應完整。
/// - `Ok(None)`：還需要更多資料（`eof` 為 `false` 時才會出現）。
/// - `Err(_)`：格式錯誤，或連線在回應完整前就結束了。
///
/// 每收到一段資料就呼叫一次：有 `Content-Length` 或 chunked 時收完就停，
/// 不必等 server 關閉連線；兩者都沒有時才以 EOF 作為 body 的結尾。
pub fn parse_response(buf: &[u8], eof: bool) -> Result<Option<HttpResponse>, TransportError> {
    let Some(head_end) = find(buf, b"\r\n\r\n", 0) else {
        return incomplete(
            eof,
            "connection closed before the HTTP headers were complete",
        );
    };
    let head = std::str::from_utf8(&buf[..head_end])
        .map_err(|_| err("HTTP headers are not valid text"))?;
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or("");
    let mut parts = status_line.split(' ');
    let version = parts.next().unwrap_or("");
    if !version.starts_with("HTTP/1.") {
        return Err(err(format!("not an HTTP/1.x response: {status_line:?}")));
    }
    let status: u16 = parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| err(format!("cannot parse HTTP status: {status_line:?}")))?;

    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        if name.eq_ignore_ascii_case("content-length") {
            content_length = Some(
                value
                    .parse()
                    .map_err(|_| err(format!("cannot parse Content-Length: {value:?}")))?,
            );
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            chunked = value
                .split(',')
                .any(|v| v.trim().eq_ignore_ascii_case("chunked"));
        }
    }

    let data = &buf[head_end + 4..];
    // RFC 9112：同時出現時 Transfer-Encoding 優先，Content-Length 必須忽略。
    let body = if chunked {
        match parse_chunked(data, eof)? {
            Some(body) => body,
            None => return Ok(None),
        }
    } else if let Some(len) = content_length {
        if len > MAX_RESPONSE_BYTES {
            return Err(err("response too large"));
        }
        if data.len() < len {
            return incomplete(
                eof,
                "connection closed before the response body was complete",
            );
        }
        data[..len].to_vec()
    } else if eof {
        data.to_vec()
    } else {
        return Ok(None);
    };
    Ok(Some(HttpResponse { status, body }))
}

/// 送出 `POST /ctl` 並等待回應。`read_timeout` 是單次讀取的上限
/// （`wait` 長輪詢要比 server 的等待期限長，見 `run.rs`）。
pub fn post_ctl(
    port: u16,
    token: &str,
    body: &[u8],
    read_timeout: Duration,
) -> Result<HttpResponse, TransportError> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT)
        .map_err(|e| err(format!("cannot connect to Helm ({addr}): {e}")))?;
    stream
        .set_read_timeout(Some(read_timeout))
        .and_then(|_| stream.set_write_timeout(Some(CONNECT_TIMEOUT)))
        .map_err(|e| err(format!("cannot set connection timeouts: {e}")))?;
    // 請求很小，關掉 Nagle 讓它一次送出，不必等 ACK。
    let _ = stream.set_nodelay(true);
    stream
        .write_all(&build_request(port, token, body))
        .map_err(|e| err(format!("failed to send request: {e}")))?;

    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 8192];
    loop {
        let n = match stream.read(&mut chunk) {
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                return Err(err("Helm did not respond in time"));
            }
            Err(e) => return Err(err(format!("failed to read response: {e}"))),
        };
        let eof = n == 0;
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > MAX_RESPONSE_BYTES + 64 * 1024 {
            return Err(err("response too large"));
        }
        if let Some(resp) = parse_response(&buf, eof)? {
            return Ok(resp);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn complete(raw: &[u8]) -> HttpResponse {
        parse_response(raw, false)
            .expect("合法回應")
            .expect("回應應該已經完整")
    }

    #[test]
    fn request_has_required_headers() {
        let req = String::from_utf8(build_request(4567, "tok", b"{\"v\":1}")).unwrap();
        assert!(req.starts_with("POST /ctl HTTP/1.1\r\n"));
        assert!(req.contains("\r\nHost: 127.0.0.1:4567\r\n"));
        assert!(req.contains("\r\nX-Helm-Ctl-Token: tok\r\n"));
        assert!(req.contains("\r\nContent-Type: application/json\r\n"));
        assert!(req.contains("\r\nContent-Length: 7\r\n"));
        assert!(req.contains("\r\nConnection: close\r\n"));
        assert!(req.ends_with("\r\n\r\n{\"v\":1}"));
    }

    #[test]
    fn content_length_body() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\nContent-Type: application/json\r\n\r\n{\"ok\":true}";
        let resp = complete(raw);
        assert_eq!(resp.status, 200);
        assert_eq!(resp.body, b"{\"ok\":true}");
        // header 名稱不分大小寫；多出來的位元組不算進 body。
        let raw = b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 2\r\n\r\n{}garbage";
        let resp = complete(raw);
        assert_eq!(resp.status, 401);
        assert_eq!(resp.body, b"{}");
    }

    #[test]
    fn content_length_incomplete() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\n{\"ok\":";
        assert_eq!(parse_response(raw, false), Ok(None));
        assert!(parse_response(raw, true).is_err());
    }

    #[test]
    fn header_incomplete() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Len";
        assert_eq!(parse_response(raw, false), Ok(None));
        assert!(parse_response(raw, true).is_err());
        assert!(parse_response(b"", true).is_err());
    }

    #[test]
    fn chunked_body() {
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{\"ok\"\r\n6;ext=1\r\n:true}\r\n0\r\n\r\n";
        let resp = complete(raw);
        assert_eq!(resp.body, b"{\"ok\":true}");
        // 大寫十六進位、Transfer-Encoding 優先於 Content-Length。
        let raw = b"HTTP/1.1 200 OK\r\nContent-Length: 999\r\nTransfer-Encoding: gzip, Chunked\r\n\r\nB\r\n{\"ok\":true}\r\n0\r\n\r\n";
        assert_eq!(complete(raw).body, b"{\"ok\":true}");
        // 有 trailer 的情況。
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\nX-Trailer: 1\r\n\r\n";
        assert_eq!(complete(raw).body, b"{}");
    }

    #[test]
    fn chunked_incomplete_and_malformed() {
        let head = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n".to_vec();
        for tail in [
            &b"5\r\n{\"o"[..],
            b"5",
            b"5\r\n{\"ok\"\r\n",
            b"5\r\n{\"ok\"\r\n0\r\n",
        ] {
            let mut raw = head.clone();
            raw.extend_from_slice(tail);
            assert_eq!(parse_response(&raw, false), Ok(None), "tail={tail:?}");
        }
        // 送完最後一個 chunk 就關閉連線（少了結尾空行）也接受。
        let mut raw = head.clone();
        raw.extend_from_slice(b"2\r\n{}\r\n0\r\n");
        assert_eq!(parse_response(&raw, true).unwrap().unwrap().body, b"{}");
        // chunk 中途斷線是錯誤。
        let mut raw = head.clone();
        raw.extend_from_slice(b"5\r\n{\"o");
        assert!(parse_response(&raw, true).is_err());
        // 大小不是十六進位。
        let mut raw = head.clone();
        raw.extend_from_slice(b"zz\r\n");
        assert!(parse_response(&raw, false).is_err());
        // chunk 資料後面不是 CRLF。
        let mut raw = head;
        raw.extend_from_slice(b"2\r\n{}XX0\r\n\r\n");
        assert!(parse_response(&raw, false).is_err());
    }

    #[test]
    fn body_until_eof() {
        let raw = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"ok\":true}";
        // 沒有長度資訊時，連線還沒關閉就不能斷定 body 已經結束。
        assert_eq!(parse_response(raw, false), Ok(None));
        let resp = parse_response(raw, true).unwrap().unwrap();
        assert_eq!(resp.body, b"{\"ok\":true}");
        // HTTP/1.0 也接受。
        let raw = b"HTTP/1.0 503 Service Unavailable\r\n\r\n";
        let resp = parse_response(raw, true).unwrap().unwrap();
        assert_eq!(resp.status, 503);
        assert!(resp.body.is_empty());
    }

    #[test]
    fn rejects_non_http() {
        assert!(parse_response(b"SSH-2.0-OpenSSH\r\n\r\n", false).is_err());
        assert!(parse_response(b"HTTP/1.1 abc\r\n\r\n", false).is_err());
        assert!(parse_response(b"HTTP/1.1 200 OK\r\nContent-Length: x\r\n\r\n", false).is_err());
    }
}
