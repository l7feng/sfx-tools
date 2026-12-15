//! 首次点击激活修正（2026-12-10）。
//!
//! 问题：从 Pro Tools 等其它程序切回 SFX TOOLS 时，第一下点在素材上只想直接拖出，
//! 实际却只激活了窗口，鼠标按下没有进到 WebView2，必须再点一次。
//!
//! 根因：WebView2 的渲染窗口属于 msedgewebview2.exe，它在本进程未激活时会自己处理
//! WM_MOUSEACTIVATE 并返回 MA_ACTIVATEANDEAT —— 激活窗口、丢掉这一次按下。跨进程
//! 窗口没法 SetWindowSubclass，所以只给本进程窗口挂子类覆盖不到它。
//!
//! 处理：装一个 WH_MOUSE_LL 低级鼠标钩子。按下左/右键时，如果落点确实在本窗口内、
//! 且当前前台不是本进程，就在钩子里先把主窗口激活：前台进程持有输入队列时
//! SetForegroundWindow 会失败，所以先 AttachThreadInput 到前台线程，激活后再摘掉。
//! 等这次按下真正投递时窗口已经是激活状态，WebView2 不再把它当成「仅激活窗口」。
//! 事件照常放行，不改变任何按键语义。同时保留主窗口与 WRY_WEBVIEW 子窗口的
//! WM_MOUSEACTIVATE 子类化作为兜底。
#![cfg(windows)]

use std::sync::atomic::{AtomicIsize, Ordering};
use std::time::Duration;
use tauri::Manager;
use windows::core::BOOL;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, EnumChildWindows, GetAncestor, GetClassNameW, GetForegroundWindow, GetMessageW,
    GetWindowRect, GetWindowThreadProcessId, IsHungAppWindow, SetForegroundWindow,
    SetWindowsHookExW, WindowFromPoint, GA_ROOT, MA_ACTIVATE, MSG, MSLLHOOKSTRUCT, WH_MOUSE_LL,
    WM_LBUTTONDOWN, WM_MOUSEACTIVATE, WM_RBUTTONDOWN,
};

const SUBCLASS_ID: usize = 0x5346_5801; // "SFX\0" 标记，避免和其它子类冲突

/// 主窗口句柄（顶级窗口），供低级鼠标钩子判断落点与激活。
static MAIN_HWND: AtomicIsize = AtomicIsize::new(0);

unsafe extern "system" fn first_click_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    _data: usize,
) -> LRESULT {
    if msg == WM_MOUSEACTIVATE {
        return LRESULT(MA_ACTIVATE as isize);
    }
    unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
}

fn class_of(hwnd: HWND) -> String {
    let mut buffer = [0u16; 96];
    let len = unsafe { GetClassNameW(hwnd, &mut buffer) };
    if len <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buffer[..len as usize])
}

fn process_of(hwnd: HWND) -> u32 {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid as *mut u32)) };
    pid
}

/// 只给本进程的窗口挂子类：WebView2 的渲染窗口属于 msedgewebview2.exe，跨进程
/// SetWindowSubclass 不成立，跳过即可。
fn install_one(hwnd: HWND) {
    if hwnd.0.is_null() || process_of(hwnd) != std::process::id() {
        return;
    }
    unsafe {
        let _ = SetWindowSubclass(hwnd, Some(first_click_proc), SUBCLASS_ID, 0);
    }
}

unsafe extern "system" fn visit_child(hwnd: HWND, _param: LPARAM) -> BOOL {
    let class = class_of(hwnd);
    if class == "WRY_WEBVIEW" || class.starts_with("Chrome_WidgetWin") {
        install_one(hwnd);
    }
    true.into()
}

/// 给主窗口及其 WebView2 子窗口安装兜底子类。必须在 Tauri 主线程调用。
fn install(window: &tauri::WebviewWindow) {
    let Ok(hwnd) = window.hwnd() else { return };
    let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
    let root = if root.0.is_null() { hwnd } else { root };
    MAIN_HWND.store(root.0 as isize, Ordering::Relaxed);
    install_one(root);
    install_one(hwnd);
    unsafe {
        let _ = EnumChildWindows(Some(root), Some(visit_child), LPARAM(0));
    }
}

/// 把主窗口提前激活：先挂到前台线程的输入队列，SetForegroundWindow 才不会被拒；
/// 前台程序无响应时直接放弃，避免拖住鼠标钩子。
fn activate_before_click(main: HWND) {
    let fg = unsafe { GetForegroundWindow() };
    if fg == main || process_of(fg) == std::process::id() {
        return;
    }
    if unsafe { IsHungAppWindow(fg) }.as_bool() {
        return;
    }
    let fg_thread = unsafe { GetWindowThreadProcessId(fg, None) };
    let me = unsafe { GetCurrentThreadId() };
    let attached = if fg_thread != 0 && fg_thread != me {
        unsafe { AttachThreadInput(me, fg_thread, true) }.as_bool()
    } else {
        false
    };
    let _ = unsafe { SetForegroundWindow(main) };
    if attached {
        let _ = unsafe { AttachThreadInput(me, fg_thread, false) };
    }
}

unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 && (wparam.0 == WM_LBUTTONDOWN as usize || wparam.0 == WM_RBUTTONDOWN as usize) {
        let info = unsafe { &*(lparam.0 as *const MSLLHOOKSTRUCT) };
        let raw = MAIN_HWND.load(Ordering::Relaxed);
        if raw != 0 {
            let main = HWND(raw as *mut core::ffi::c_void);
            let mut rect = windows::Win32::Foundation::RECT::default();
            if unsafe { GetWindowRect(main, &mut rect) }.is_ok()
                && info.pt.x >= rect.left
                && info.pt.x < rect.right
                && info.pt.y >= rect.top
                && info.pt.y < rect.bottom
            {
                // 只处理真正点到本窗口的情况：窗口可能被别的程序盖住，那个坐标虽然落在
                // 本窗口矩形内，最上层窗口却不是我们，此时绝不能抢前台。
                let under = unsafe { WindowFromPoint(info.pt) };
                let under_root = unsafe { GetAncestor(under, GA_ROOT) };
                if !under.0.is_null() && under_root == main {
                    activate_before_click(main);
                }
            }
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

/// 装低级鼠标钩子并跑消息循环。钩子线程必须自己 GetMessage，否则回调不会触发。
fn install_hook() {
    std::thread::spawn(|| unsafe {
        let Ok(_hook) = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), None, 0) else {
            return;
        };
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {}
    });
}

/// 启动阶段 WebView2 可能还在初始化：后台线程每 250ms 补装一次，最多 20 次（约 5 秒），
/// 每次补装都切回 Tauri 主线程执行。鼠标钩子只装一次。
pub fn install_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        install(&window);
    }
    install_hook();
    let app = app.clone();
    std::thread::spawn(move || {
        for _ in 0..20u32 {
            std::thread::sleep(Duration::from_millis(250));
            let app_for_call = app.clone();
            if app
                .run_on_main_thread(move || {
                    if let Some(window) = app_for_call.get_webview_window("main") {
                        install(&window);
                    }
                })
                .is_err()
            {
                return;
            }
        }
    });
}
