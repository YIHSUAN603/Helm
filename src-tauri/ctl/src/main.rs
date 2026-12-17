// 刻意不設定 `windows_subsystem = "windows"`：helm-ctl 必須是 console 程式，
// 腳本才抓得到 stdout、cmd 才會等它結束（主程式做不到這點，見設計稿 §1）。

use std::io::Write;

fn main() {
    // 用 args_os 而不是 args：後者遇到無法轉成 UTF-8 的參數會直接 panic，
    // 這裡改成正常的用法錯誤（exit 2）。
    let mut args = Vec::new();
    for arg in std::env::args_os().skip(1) {
        match arg.into_string() {
            Ok(s) => args.push(s),
            Err(raw) => {
                eprintln!("helm-ctl: argument is not valid Unicode: {raw:?}");
                std::process::exit(2);
            }
        }
    }
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let stderr = std::io::stderr();
    let code = helm_ctl::main_with(
        &args,
        std::env::var("HELM_EVENT_PORT").ok(),
        std::env::var("HELM_CTL_TOKEN").ok(),
        &mut stdin.lock(),
        &mut stdout.lock(),
        &mut stderr.lock(),
    );
    let _ = std::io::stdout().flush();
    std::process::exit(code);
}
