//! helm-ctl：在 Helm 的終端機裡用指令控制 Helm（見 docs/scripting-design.md）。
//!
//! 所有邏輯放在 lib，`main.rs` 只負責接上真正的 argv、環境變數和標準輸出入，
//! 這樣參數解析、HTTP 解析、wait 迴圈都能直接用 cargo test 驗證。

pub mod args;
pub mod http;
pub mod output;
pub mod run;

pub use args::{parse_args, Command, Invocation, SendText, SplitDir, UsageError, WaitCond};
pub use run::{execute, main_with, wait_loop, Connection, Failure, HttpTransport, Transport};
