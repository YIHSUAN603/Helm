// 系統剪貼簿寫入。WKWebView 只准使用者手勢當下寫剪貼簿，終端機程式的 OSC 52
// 是非同步到達的輸出，navigator.clipboard 會被拒，所以 macOS 由原生端寫入。
// 不用 pbcopy：它會把 RTF／EPS 開頭的文字當成該格式，而不是純文字。

#[cfg(target_os = "macos")]
fn write_text(pasteboard: &objc2::runtime::AnyObject, text: &str) -> bool {
    use objc2::msg_send;
    use objc2_foundation::NSString;
    let text = NSString::from_str(text);
    // NSPasteboardTypeString 的值。
    let kind = NSString::from_str("public.utf8-plain-text");
    // SAFETY: 呼叫端傳入 NSPasteboard；selector 與型別依 AppKit 標頭。
    unsafe {
        let _: isize = msg_send![pasteboard, clearContents];
        msg_send![pasteboard, setString: &*text, forType: &*kind]
    }
}

/// 刻意是同步指令：在主執行緒執行，寫入順序即呼叫順序。
#[tauri::command]
pub fn clipboard_write_text(text: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use objc2::{class, msg_send, rc::Retained, runtime::AnyObject};
        // SAFETY: +generalPasteboard 回傳共用的 NSPasteboard。
        let pasteboard: Retained<AnyObject> =
            unsafe { msg_send![class!(NSPasteboard), generalPasteboard] };
        if write_text(&pasteboard, &text) {
            Ok(())
        } else {
            Err("pasteboard write failed".into())
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = text;
        Err("native clipboard is only available on macOS".into())
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use objc2::{class, msg_send, rc::Retained, runtime::AnyObject};
    use objc2_foundation::NSString;

    #[test]
    fn writes_plain_text_even_when_it_looks_like_rtf() {
        // 用獨立的 pasteboard，不動到使用者的剪貼簿。
        let pasteboard: Retained<AnyObject> =
            unsafe { msg_send![class!(NSPasteboard), pasteboardWithUniqueName] };
        for text in ["中文 🚀\n第二行", "{\\rtf1 hi}", "%!PS-Adobe EPSF"] {
            assert!(super::write_text(&pasteboard, text));
            let kind = NSString::from_str("public.utf8-plain-text");
            let read: Option<Retained<NSString>> =
                unsafe { msg_send![&*pasteboard, stringForType: &*kind] };
            assert_eq!(read.map(|s| s.to_string()).as_deref(), Some(text));
        }
        let _: () = unsafe { msg_send![&*pasteboard, releaseGlobally] };
    }
}
