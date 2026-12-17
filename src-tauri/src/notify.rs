// 桌面通知：由 Rust 端送出並掛上點擊回呼（官方 plugin-notification 在桌面
// 偵測不到點擊，故各平台改用原生 backend）。使用者點擊通知時，emit
// `notify://activate` 帶上 session_id，前端據此聚焦視窗並切換到該 session。
//
// macOS 26 (Tahoe) 起，舊的 NSUserNotification API 已無法送達通知，故改用現代的
// UserNotifications framework（UNUserNotificationCenter）。該 API 只在已簽章的
// .app bundle 內可用，因此未包裝（`tauri dev`）時退回 osascript（可顯示但無點擊
// 回呼）。註冊 delegate 與請求授權在 `init`（於 lib.rs setup 呼叫）。
use tauri::{AppHandle, Emitter};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptButtons {
    prompt_id: String,
    labels: Vec<String>,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PromptSelection<'a> {
    session_id: &'a str,
    prompt_id: &'a str,
    index: usize,
}

fn activate(app: &AppHandle, session_id: &str, prompt_id: Option<&str>, action: Option<&str>) {
    if let (Some(prompt_id), Some(index)) = (prompt_id, action.and_then(|id| id.parse().ok())) {
        let _ = app.emit(
            "notify://choose",
            PromptSelection {
                session_id,
                prompt_id,
                index,
            },
        );
    } else {
        let _ = app.emit("notify://activate", session_id);
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn escape_notification_markup(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('\'', "&apos;")
        .replace('"', "&quot;")
}

/// 通知後端狀態，供前端（SettingsDialog）顯示與引導修復。macOS 的 osascript
/// fallback 通知歸屬 Script Editor、點擊無法聚焦回 Helm，必須讓使用者看得到
/// 目前走哪條路徑、以及授權失敗的原因。
#[derive(serde::Serialize)]
pub struct NotificationStatus {
    /// "system" = 原生通知（點擊可聚焦）；"fallback" = osascript（點擊無回呼）。
    backend: &'static str,
    /// 是否從真正的 .app bundle 執行（false = `tauri dev`，只能走 fallback）。
    bundled: bool,
    /// UNUserNotificationCenter 授權是否成功。
    granted: bool,
    /// 授權失敗原因（NSError 描述或 "denied by user"）。
    reason: Option<String>,
}

/// 查詢目前通知後端狀態。Windows / Linux 的原生 backend 一律有點擊回呼。
#[tauri::command]
pub fn notification_status() -> NotificationStatus {
    #[cfg(target_os = "macos")]
    {
        macos::status()
    }
    #[cfg(not(target_os = "macos"))]
    {
        NotificationStatus {
            backend: "system",
            bundled: true,
            granted: true,
            reason: None,
        }
    }
}

/// 開啟系統的通知設定頁（macOS），讓使用者把 Helm 的通知改為允許。
/// 其他平台為 no-op。
#[tauri::command]
pub fn open_notification_settings() {
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.notifications")
            .spawn();
    }
}

/// 送出通知，並在使用者點擊時 emit `notify://activate`（payload = session_id）。
/// 通知本身送不出去時靜默忽略（沿用前端原本的行為）。
#[tauri::command]
pub fn notify_session(
    app: AppHandle,
    session_id: String,
    title: String,
    body: String,
    buttons: Option<PromptButtons>,
) {
    #[cfg(windows)]
    {
        use tauri_winrt_notification::Toast;
        // 安裝後的 app 會有自己的 AUMID；開發階段沒有註冊，退回 PowerShell id
        // （通知會誤標來源為 PowerShell，但點擊回呼仍可運作）。
        let mut toast = Toast::new(Toast::POWERSHELL_APP_ID)
            .title(&title)
            .text1(&body);
        if let Some(buttons) = &buttons {
            for (index, label) in buttons.labels.iter().take(5).enumerate() {
                // WinRT inserts button labels into a single-quoted XML attribute.
                toast = toast.add_button(&escape_notification_markup(label), &index.to_string());
            }
        }
        let _ = toast
            .on_activated(move |action| {
                activate(
                    &app,
                    &session_id,
                    buttons.as_ref().map(|b| b.prompt_id.as_str()),
                    action.as_deref(),
                );
                Ok(())
            })
            .show();
    }

    #[cfg(target_os = "linux")]
    {
        use notify_rust::Notification;
        // "default" = 點擊通知本體（多數桌面環境）。wait_for_action 會阻塞，
        // 必須丟到獨立執行緒。
        let mut notification = Notification::new();
        // freedesktop notification bodies can contain markup. Show menu text literally.
        let body = if buttons.is_some() {
            escape_notification_markup(&body)
        } else {
            body
        };
        notification
            .summary(&title)
            .body(&body)
            .action("default", "Open");
        if let Some(buttons) = &buttons {
            for (index, label) in buttons.labels.iter().take(5).enumerate() {
                notification.action(&index.to_string(), label);
            }
        }
        if let Ok(handle) = notification.show() {
            std::thread::spawn(move || {
                handle.wait_for_action(|action| {
                    if action == "default" || action.parse::<usize>().is_ok() {
                        activate(
                            &app,
                            &session_id,
                            buttons.as_ref().map(|b| b.prompt_id.as_str()),
                            Some(action),
                        );
                    }
                });
            });
        }
    }

    #[cfg(target_os = "macos")]
    {
        let _ = app.run_on_main_thread(move || macos::send(session_id, title, body, buttons));
    }

    // 其他平台：無操作（避免未使用參數告警）。
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = (app, session_id, title, body, buttons);
    }
}

/// 於 app 啟動時初始化平台通知支援。目前僅 macOS 需要（在 app 完成啟動前註冊
/// UNUserNotificationCenter delegate 並請求授權）；其他平台為 no-op。
pub fn init(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    macos::init(app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

#[cfg(target_os = "macos")]
mod macos {
    use std::cell::RefCell;
    use std::collections::VecDeque;
    use std::process::Command;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, OnceLock};

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, NSObject, ProtocolObject};
    use objc2::{define_class, msg_send, AllocAnyThread};
    use objc2_foundation::{NSArray, NSBundle, NSError, NSObjectProtocol, NSSet, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotification, UNNotificationAction,
        UNNotificationActionOptions, UNNotificationCategory, UNNotificationCategoryOptions,
        UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
        UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };
    use tauri::AppHandle;

    use super::{activate, PromptButtons};

    thread_local! {
        // 註冊類別時會取代整組類別，保留近期各通知使用的類別和按鈕文字。
        static PROMPT_CATEGORIES: RefCell<VecDeque<Retained<UNNotificationCategory>>> =
            const { RefCell::new(VecDeque::new()) };
    }

    /// 於 `init` 設定；delegate 讀取它以 emit `notify://activate`。
    static APP: OnceLock<AppHandle> = OnceLock::new();

    /// UNUserNotificationCenter 授權是否成功。未簽章的 app（codesign 缺失時
    /// requestAuthorization 直接回錯誤、不會跳提示）或使用者拒絕授權時維持
    /// false，`send` 據此退回 osascript，而不是把通知丟進送不出去的 UN request。
    static AUTH_GRANTED: AtomicBool = AtomicBool::new(false);

    /// 最近一次授權失敗的原因（NSError 描述或 "denied by user"）。授權成功時清空。
    /// 打包後 stderr 看不到，前端經 `notification_status` 讀取顯示給使用者。
    static AUTH_ERROR: Mutex<Option<String>> = Mutex::new(None);

    /// 是否從真正的 `.app` bundle 執行。未包裝的行程（如 `tauri dev`）呼叫
    /// UNUserNotificationCenter 會擲例外，故所有 UN 呼叫都先過此檢查，否則退回
    /// osascript。
    fn is_bundled() -> bool {
        NSBundle::mainBundle().bundleIdentifier().is_some()
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "HelmNotificationDelegate"]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            // 點擊通知 → 聚焦視窗並切換到該 session（identifier = session_id）。
            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                completion: &block2::DynBlock<dyn Fn()>,
            ) {
                if let Some(app) = APP.get() {
                    let request = response.notification().request();
                    let category = request.content().categoryIdentifier().to_string();
                    activate(
                        app,
                        &request.identifier().to_string(),
                        Some(&category),
                        Some(&response.actionIdentifier().to_string()),
                    );
                }
                completion.call(());
            }

            // 即使 Helm 在前景也顯示 banner（前端的聚焦抑制在抵達 Rust 前已先執行）。
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &UNUserNotificationCenter,
                _notification: &UNNotification,
                completion: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                completion.call((UNNotificationPresentationOptions::Banner
                    | UNNotificationPresentationOptions::Sound,));
            }
        }
    );

    pub fn init(app: &AppHandle) {
        let _ = APP.set(app.clone());
        if !is_bundled() {
            return; // dev build → osascript fallback，不需 delegate/授權
        }
        let center = UNUserNotificationCenter::currentNotificationCenter();

        // `delegate` 為 weak property —— 自行保留 delegate 直到 app 結束。
        let delegate = Delegate::alloc().set_ivars(());
        let delegate: Retained<Delegate> = unsafe { msg_send![super(delegate), init] };
        center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        std::mem::forget(delegate);

        request_authorization();
    }

    /// 呼叫 requestAuthorization，結果寫入 AUTH_GRANTED / AUTH_ERROR。失敗
    /// （未簽章 app、使用者拒絕）要留下可診斷的訊息，否則通知會無聲消失。
    /// 授權狀態為 undetermined 時系統會跳提示；已 denied 時立即回 false 不打擾，
    /// 但使用者事後在系統設定改為允許後，重呼叫即可翻正 AUTH_GRANTED。
    fn request_authorization() {
        let handler = RcBlock::new(|granted: Bool, err: *mut NSError| {
            AUTH_GRANTED.store(granted.as_bool(), Ordering::Relaxed);
            let reason = if granted.as_bool() {
                None
            } else {
                Some(match unsafe { err.as_ref() } {
                    Some(e) => e.localizedDescription().to_string(),
                    None => "denied by user".to_string(),
                })
            };
            if let Some(r) = &reason {
                eprintln!("[helm] notification authorization failed: {r}");
            }
            *AUTH_ERROR.lock().unwrap() = reason;
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .requestAuthorizationWithOptions_completionHandler(
                UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
                &handler,
            );
    }

    pub fn status() -> super::NotificationStatus {
        let bundled = is_bundled();
        let granted = AUTH_GRANTED.load(Ordering::Relaxed);
        super::NotificationStatus {
            backend: if bundled && granted {
                "system"
            } else {
                "fallback"
            },
            bundled,
            granted,
            reason: AUTH_ERROR.lock().unwrap().clone(),
        }
    }

    fn register_prompt_category(center: &UNUserNotificationCenter, buttons: &PromptButtons) {
        let actions: Vec<_> = buttons
            .labels
            .iter()
            .take(4)
            .enumerate()
            .map(|(index, label)| {
                UNNotificationAction::actionWithIdentifier_title_options(
                    &NSString::from_str(&index.to_string()),
                    &NSString::from_str(label),
                    UNNotificationActionOptions::empty(),
                )
            })
            .collect();
        let category =
            UNNotificationCategory::categoryWithIdentifier_actions_intentIdentifiers_options(
                &NSString::from_str(&buttons.prompt_id),
                &NSArray::from_retained_slice(&actions),
                &NSArray::new(),
                UNNotificationCategoryOptions::empty(),
            );
        PROMPT_CATEGORIES.with_borrow_mut(|categories| {
            categories.push_back(category);
            if categories.len() > 64 {
                categories.pop_front();
            }
            center.setNotificationCategories(&NSSet::from_retained_slice(
                categories.make_contiguous(),
            ));
        });
    }

    pub fn send(session_id: String, title: String, body: String, buttons: Option<PromptButtons>) {
        if is_bundled() && AUTH_GRANTED.load(Ordering::Relaxed) {
            let center = UNUserNotificationCenter::currentNotificationCenter();
            let content = UNMutableNotificationContent::new();
            content.setTitle(&NSString::from_str(&title));
            content.setBody(&NSString::from_str(&body));
            if let Some(buttons) = &buttons {
                register_prompt_category(&center, buttons);
                content.setCategoryIdentifier(&NSString::from_str(&buttons.prompt_id));
            }
            let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
                &NSString::from_str(&session_id),
                &content,
                None,
            );
            center.addNotificationRequest_withCompletionHandler(&request, None);
        } else {
            // 授權失敗但已打包：重試授權（非同步）。使用者事後才在系統設定允許
            // 通知時，下一則通知就能走原生路徑，不必重啟 app。
            if is_bundled() {
                request_authorization();
            }
            // Dev 或授權失敗時退回：osascript。文字以 argv 傳入（不插入腳本字串）以避免 AppleScript
            // 注入。title 為 item 1（受控/已在地化，不會以 '-' 開頭），body 為 item 2。
            let _ = Command::new("osascript")
                .arg("-e")
                .arg("on run argv")
                .arg("-e")
                .arg("display notification (item 2 of argv) with title (item 1 of argv)")
                .arg("-e")
                .arg("end run")
                .arg(&title)
                .arg(&body)
                .spawn();
        }
    }
}
