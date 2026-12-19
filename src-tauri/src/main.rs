// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// Native "Save as…" dialog, then write the backup where the user chose.
/// Returns the saved path, or `None` if the dialog was cancelled.
#[tauri::command]
async fn save_backup_file(default_name: String, contents: String) -> Result<Option<String>, String> {
    let picked = rfd::AsyncFileDialog::new()
        .set_title("Save Spoti backup")
        .set_file_name(&default_name)
        .add_filter("Spoti backup", &["spotibak"])
        .add_filter("JSON", &["json"])
        .save_file()
        .await;

    let Some(handle) = picked else { return Ok(None) };
    let path = handle.path().to_path_buf();
    let display = path.display().to_string();

    tauri::async_runtime::spawn_blocking(move || std::fs::write(&path, contents))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;

    Ok(Some(display))
}

#[cfg(windows)]
mod taskbar {
    use std::cell::RefCell;
    use std::ffi::c_void;
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicU32, Ordering};
    use tauri::{AppHandle, Emitter, Manager};
    use windows::core::{BOOL, PCWSTR, w};
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        ANTIALIASED_QUALITY, BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CLIP_DEFAULT_PRECIS,
        CreateBitmap, CreateCompatibleDC, CreateDIBSection, CreateFontW, DEFAULT_CHARSET,
        DIB_RGB_COLORS, DT_CENTER, DT_SINGLELINE, DT_VCENTER, DeleteDC, DeleteObject, DrawTextW,
        FF_DONTCARE, FW_NORMAL, HDC, HGDIOBJ, OUT_DEFAULT_PRECIS, SelectObject, SetBkMode,
        SetTextColor, TRANSPARENT,
    };
    use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx};
    use windows::Win32::UI::Shell::{
        DefSubclassProc, ITaskbarList3, SetWindowSubclass, THB_FLAGS, THB_ICON, THB_TOOLTIP,
        THBN_CLICKED, THUMBBUTTON, TaskbarList,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateIconIndirect, HICON, ICONINFO, RegisterWindowMessageW, WM_COMMAND,
    };

    const ID_PREV: u32 = 1;
    const ID_PLAY: u32 = 2;
    const ID_NEXT: u32 = 3;
    const SUBCLASS_ID: usize = 0x5350_5449;
    const ICON_SIZE: i32 = 16;

    struct TaskbarState {
        api: ITaskbarList3,
        hwnd: HWND,
        // [previous, play, pause, next]
        icons: [HICON; 4],
        playing: bool,
        added: bool,
    }

    thread_local! {
        static STATE: RefCell<Option<TaskbarState>> = const { RefCell::new(None) };
    }
    static APP: OnceLock<AppHandle> = OnceLock::new();
    static TASKBAR_CREATED_MSG: AtomicU32 = AtomicU32::new(0);

    fn null_icon() -> HICON {
        HICON(std::ptr::null_mut())
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Render a Segoe Fluent/MDL2 glyph to a white 16px HICON for the thumbbar.
    fn glyph_icon(glyph: u16) -> Option<HICON> {
        unsafe {
            let hdc: HDC = CreateCompatibleDC(None);
            if hdc.is_invalid() {
                return None;
            }

            let mut bmi = BITMAPINFO::default();
            bmi.bmiHeader = BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: ICON_SIZE,
                biHeight: -ICON_SIZE,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            };
            let mut bits: *mut c_void = std::ptr::null_mut();
            let hbmp = match CreateDIBSection(Some(hdc), &bmi, DIB_RGB_COLORS, &mut bits, None, 0) {
                Ok(b) if !bits.is_null() => b,
                _ => {
                    let _ = DeleteDC(hdc);
                    return None;
                }
            };
            let old_bmp = SelectObject(hdc, HGDIOBJ(hbmp.0));

            // "Segoe MDL2 Assets" ships with Windows 10 and 11 and has all four transport glyphs.
            let face = wide("Segoe MDL2 Assets");
            let font = CreateFontW(
                -14, 0, 0, 0, FW_NORMAL.0 as i32, 0, 0, 0, DEFAULT_CHARSET,
                OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, ANTIALIASED_QUALITY,
                FF_DONTCARE.0 as u32, PCWSTR(face.as_ptr()),
            );
            let old_font = SelectObject(hdc, HGDIOBJ(font.0));

            SetBkMode(hdc, TRANSPARENT);
            SetTextColor(hdc, COLORREF(0x00FF_FFFF));
            let mut rect = RECT { left: 0, top: 0, right: ICON_SIZE, bottom: ICON_SIZE };
            let mut text = [glyph];
            DrawTextW(hdc, &mut text, &mut rect, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

            // Turn the grayscale coverage on black into white pixels with alpha.
            let pixels = std::slice::from_raw_parts_mut(bits as *mut u32, (ICON_SIZE * ICON_SIZE) as usize);
            for px in pixels.iter_mut() {
                let p = *px;
                let r = (p >> 16) & 0xFF;
                let g = (p >> 8) & 0xFF;
                let b = p & 0xFF;
                let coverage = r.max(g).max(b);
                *px = (coverage << 24) | 0x00FF_FFFF;
            }

            SelectObject(hdc, old_font);
            SelectObject(hdc, old_bmp);
            let _ = DeleteObject(HGDIOBJ(font.0));
            let _ = DeleteDC(hdc);

            let mask = CreateBitmap(ICON_SIZE, ICON_SIZE, 1, 1, None);
            let info = ICONINFO {
                fIcon: BOOL(1),
                xHotspot: 0,
                yHotspot: 0,
                hbmMask: mask,
                hbmColor: hbmp,
            };
            let icon = CreateIconIndirect(&info).ok();
            let _ = DeleteObject(HGDIOBJ(hbmp.0));
            let _ = DeleteObject(HGDIOBJ(mask.0));
            icon
        }
    }

    fn button(id: u32, icon: HICON, tip: &str) -> THUMBBUTTON {
        let mut b = THUMBBUTTON::default();
        b.dwMask = THB_ICON | THB_TOOLTIP | THB_FLAGS;
        b.iId = id;
        b.hIcon = icon;
        let tip16: Vec<u16> = tip.encode_utf16().take(259).collect();
        b.szTip[..tip16.len()].copy_from_slice(&tip16);
        b
    }

    fn apply(hwnd: HWND, playing: Option<bool>) {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        }
        STATE.with(|cell| {
            let mut slot = cell.borrow_mut();
            if slot.is_none() {
                let api: ITaskbarList3 = match unsafe { CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER) } {
                    Ok(api) => api,
                    Err(e) => {
                        eprintln!("[taskbar] CoCreateInstance failed: {e}");
                        return;
                    }
                };
                unsafe { let _ = api.HrInit(); }
                let icons = [
                    glyph_icon(0xE892).unwrap_or_else(null_icon), // Previous
                    glyph_icon(0xE768).unwrap_or_else(null_icon), // Play
                    glyph_icon(0xE769).unwrap_or_else(null_icon), // Pause
                    glyph_icon(0xE893).unwrap_or_else(null_icon), // Next
                ];
                *slot = Some(TaskbarState { api, hwnd, icons, playing: false, added: false });
            }
            let Some(tb) = slot.as_mut() else { return };
            tb.hwnd = hwnd;
            if let Some(p) = playing {
                tb.playing = p;
            }
            let buttons = [
                button(ID_PREV, tb.icons[0], "Previous"),
                button(ID_PLAY, if tb.playing { tb.icons[2] } else { tb.icons[1] }, if tb.playing { "Pause" } else { "Play" }),
                button(ID_NEXT, tb.icons[3], "Next"),
            ];
            let target = tb.hwnd;
            if !tb.added {
                match unsafe { tb.api.ThumbBarAddButtons(target, &buttons) } {
                    Ok(()) => tb.added = true,
                    Err(e) => eprintln!("[taskbar] ThumbBarAddButtons failed: {e}"),
                }
            } else {
                let _ = unsafe { tb.api.ThumbBarUpdateButtons(target, &buttons) };
            }
        });
    }

    fn emit(event: &str) {
        if let Some(app) = APP.get() {
            let _ = app.emit(event, ());
        }
    }

    unsafe extern "system" fn subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _uid: usize,
        _data: usize,
    ) -> LRESULT {
        let created_msg = TASKBAR_CREATED_MSG.load(Ordering::Relaxed);
        if created_msg != 0 && msg == created_msg {
            // Explorer (re)created the taskbar button: add our buttons again.
            STATE.with(|cell| {
                if let Some(tb) = cell.borrow_mut().as_mut() {
                    tb.added = false;
                }
            });
            apply(hwnd, None);
            return LRESULT(0);
        }
        if msg == WM_COMMAND {
            let id = (wparam.0 & 0xFFFF) as u32;
            let code = ((wparam.0 >> 16) & 0xFFFF) as u32;
            if code == THBN_CLICKED {
                match id {
                    ID_PREV => { emit("taskbar-prev"); return LRESULT(0); }
                    ID_PLAY => { emit("taskbar-play-pause"); return LRESULT(0); }
                    ID_NEXT => { emit("taskbar-next"); return LRESULT(0); }
                    _ => {}
                }
            }
        }
        unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
    }

    pub fn install(app: AppHandle, hwnd: HWND) {
        let _ = APP.set(app);
        let msg = unsafe { RegisterWindowMessageW(w!("TaskbarButtonCreated")) };
        TASKBAR_CREATED_MSG.store(msg, Ordering::Relaxed);
        unsafe {
            let _ = SetWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID, 0);
        }
    }

    pub fn set_playing(app: &AppHandle, playing: bool) {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(window) = handle.get_webview_window("main") {
                if let Ok(hwnd) = window.hwnd() {
                    apply(hwnd, Some(playing));
                }
            }
        });
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BugReportLogs {
    server_log: String,
    error_log: String,
}

fn read_bug_report_log(name: &str) -> String {
    let Ok(appdata) = std::env::var("APPDATA") else {
        return String::new();
    };
    let path = std::path::Path::new(&appdata)
        .join("com.spoti.app")
        .join(name);
    let Ok(bytes) = std::fs::read(path) else {
        return String::new();
    };
    let max = 4_800_000usize;
    let slice = if bytes.len() > max {
        &bytes[bytes.len() - max..]
    } else {
        &bytes[..]
    };
    String::from_utf8_lossy(slice).into_owned()
}

#[tauri::command]
fn read_bug_report_logs() -> BugReportLogs {
    BugReportLogs {
        server_log: read_bug_report_log("server.log"),
        error_log: read_bug_report_log("server-errors.log"),
    }
}

#[tauri::command]
fn open_repo() -> Result<(), String> {
    let url = "https://github.com/goataso/spoti";
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("cmd")
            .args(["/C", "start", "", url])
            .creation_flags(0x0800_0000)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = url;
        Err("Opening links is only supported on Windows".into())
    }
}

#[tauri::command]
fn set_taskbar_playing(app: tauri::AppHandle, playing: bool) {
    #[cfg(windows)]
    taskbar::set_playing(&app, playing);
    #[cfg(not(windows))]
    let _ = (app, playing);
}

fn main() {
    use tauri::Manager;
    tauri::Builder::default()
        .plugin(tauri_plugin_sql::Builder::default().build())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_log::Builder::default().build())
        .invoke_handler(tauri::generate_handler![save_backup_file, set_taskbar_playing, read_bug_report_logs, open_repo])
        .setup(|app| {
            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(hwnd) = window.hwnd() {
                    taskbar::install(app.handle().clone(), hwnd);
                }
            }
            // The HTTP server used to be a separate `server.exe` child process.
            // It now runs inside this one, sharing the runtime: no sidecar to
            // spawn, no stdin handshake, and it exits with the app.
            tauri::async_runtime::spawn(async {
                spoti_server::serve().await;
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_, _| {});
}
