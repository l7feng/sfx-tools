//! Windows copy-only drag shared by the sample probe and registered catalog assets.
//! API checked against crabnebula-dev/drag-rs v2, drag 2.1.1.
//! The upstream Windows implementation maps Copy to DROPEFFECT_COPY.

use std::path::{Path, PathBuf};

fn validated_sample(path: &str) -> Result<PathBuf, String> {
    let requested = Path::new(path);
    if !requested.is_absolute() {
        return Err("请提供测试样本的完整路径。".into());
    }
    let sample = requested
        .canonicalize()
        .map_err(|e| format!("测试样本不可访问：{e}"))?;
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../build/s1-samples")
        .canonicalize()
        .map_err(|e| format!("专用测试样本目录不可访问：{e}"))?;
    if !sample.starts_with(&root) || !sample.is_file() {
        return Err("此验证仅允许拖出工程 build/s1-samples 内的普通测试文件。".into());
    }
    Ok(sample)
}

#[cfg(target_os = "windows")]
mod windows {
    use std::path::PathBuf;
    use std::sync::{atomic::{AtomicBool, Ordering}, mpsc};

    static DRAG_ACTIVE: AtomicBool = AtomicBool::new(false);

    struct DragGuard;
    impl Drop for DragGuard {
        fn drop(&mut self) {
            DRAG_ACTIVE.store(false, Ordering::Release);
        }
    }

    // Invoke on pointer-down while the left mouse button is still pressed.
    // OLE must run on Tauri's UI thread; only waiting for its result runs elsewhere.
    pub(super) async fn start(
        app: tauri::AppHandle,
        window: tauri::Window,
        samples: Vec<PathBuf>,
    ) -> Result<String, String> {
        DRAG_ACTIVE
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "已有拖出操作进行中。".to_string())?;
        let _guard = DragGuard;
        let (tx, rx) = mpsc::channel();
        app.run_on_main_thread(move || {
            let callback_tx = tx.clone();
            let result = drag::start_drag(
                &window,
                drag::DragItem::Files(samples),
                // Windows treats an unavailable preview as optional; retain the OS cursor.
                drag::Image::Raw(Vec::new()),
                move |result, _position| {
                    let message = match result {
                        drag::DragResult::Dropped => "系统报告已放下文件；请核对目标文件是否完整。",
                        drag::DragResult::Cancel => "拖出已取消；未报告目标接收成功。",
                    };
                    let _ = callback_tx.send(Ok(message.to_string()));
                },
                drag::Options {
                    mode: drag::DragMode::Copy,
                    ..Default::default()
                },
            );
            if let Err(error) = result {
                let _ = tx.send(Err(format!("原生拖出失败：{error}")));
            }
        })
        .map_err(|e| format!("无法调度原生拖出：{e}"))?;
        tauri::async_runtime::spawn_blocking(move || {
            rx.recv().map_err(|_| "拖出结果通道已关闭。".to_string())?
        })
        .await
        .map_err(|e| format!("等待拖出结果失败：{e}"))?
    }
}

#[tauri::command]
pub async fn drag_sample(
    app: tauri::AppHandle,
    window: tauri::Window,
    path: String,
) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    { windows::start(app, window, vec![validated_sample(&path)?]).await }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, window, path);
        Err("此阶段仅验证Windows普通文件拖出。".into())
    }
}

#[tauri::command]
pub async fn catalog_drag_out(
    app: tauri::AppHandle,
    window: tauri::Window,
    catalog: tauri::State<'_, crate::catalog::CatalogState>,
    id: String,
) -> Result<String, String> {
    let catalog=catalog.inner().clone();
    let path = tauri::async_runtime::spawn_blocking(move||catalog.resolve_asset(&id)).await.map_err(|e|e.to_string())??;
    #[cfg(target_os = "windows")]
    { windows::start(app, window, vec![path]).await }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, window, path);
        Err("素材拖出目前仅支持Windows。".into())
    }
}

/// 多选拖出的取路径结果：能拖的都拖，不能拖的只记一条原因，不让一条坏素材拖垮整次拖出。
struct DragBatch{paths:Vec<PathBuf>,skipped:usize,reason:String}

fn registered_paths(catalog:&crate::catalog::CatalogState,ids:Vec<String>)->Result<DragBatch,String>{
    if ids.is_empty()||ids.len()>100{return Err("请一次拖出1至100条素材。".into());}
    let mut unique=std::collections::HashSet::new();
    let mut paths=Vec::new();
    let mut skipped=0usize;
    let mut reason=String::new();
    for id in ids.into_iter().filter(|id|unique.insert(id.clone())){
        match catalog.resolve_asset(&id){
            Ok(path)=>paths.push(path),
            Err(error)=>{skipped+=1;if reason.is_empty(){reason=error;}}
        }
    }
    if paths.is_empty(){return Err(reason);}
    Ok(DragBatch{paths,skipped,reason})
}

#[tauri::command]
pub async fn catalog_drag_many(app:tauri::AppHandle,window:tauri::Window,catalog:tauri::State<'_,crate::catalog::CatalogState>,ids:Vec<String>)->Result<String,String>{
    let catalog=catalog.inner().clone();
    let wanted=ids.len();
    let batch=tauri::async_runtime::spawn_blocking(move||registered_paths(&catalog,ids)).await.map_err(|e|e.to_string())??;
    let (paths,skipped,reason)=(batch.paths,batch.skipped,batch.reason);
    #[cfg(windows)] {
        let message=windows::start(app,window,paths).await?;
        Ok(if skipped>0{format!("已拖出 {} 条（共选 {wanted} 条，{skipped} 条未能拖出：{reason}）。{message}",wanted-skipped)}else{message})
    }
    #[cfg(not(windows))] {let _=(app,window,paths);Err("素材拖出目前仅支持Windows。".into())}
}

/// 拖出「已处理结果」：路径由 audio_tools 的 resolve_output 校验（必须在缓存根、
/// 文件名与 job 匹配、身份未变、原素材未变），因此这里不额外做路径白名单。
#[tauri::command]
pub async fn catalog_drag_processed(app:tauri::AppHandle,window:tauri::Window,tools:tauri::State<'_,crate::audio_tools::AudioToolsState>,job_id:String,index:usize)->Result<String,String>{
    let tools=tools.inner().clone();
    let path=tauri::async_runtime::spawn_blocking(move||tools.resolve_output(&job_id,index)).await.map_err(|e|e.to_string())??;
    #[cfg(windows)] {windows::start(app,window,vec![path]).await}
    #[cfg(not(windows))] {let _=(app,window,path);Err("素材拖出目前仅支持Windows。".into())}
}

/// 3B 拖拽导出：把当前波形选区渲染成应用临时目录里的片段 WAV，再把这份临时文件交给 OLE 拖出。
/// 不弹导出窗口；选区无效或源素材变化时直接报错，不拖出任何文件。
#[tauri::command]
pub async fn audio_clip_drag_out(
    app:tauri::AppHandle,
    window:tauri::Window,
    catalog:tauri::State<'_,crate::catalog::CatalogState>,
    clips:tauri::State<'_,crate::audio_tools::ClipDragState>,
    id:String,
    start:f64,
    end:f64,
)->Result<String,String>{
    let catalog=catalog.inner().clone();
    let clips=clips.inner().clone();
    let path=tauri::async_runtime::spawn_blocking(move||clips.prepare_path(&id,start,end,&catalog)).await.map_err(|e|e.to_string())??;
    #[cfg(target_os = "windows")]
    { windows::start(app, window, vec![path]).await }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, window, path);
        Err("片段拖出目前仅支持Windows。".into())
    }
}

#[cfg(test)]
mod tests {
    use super::validated_sample;

    #[test]
    fn accepts_generated_fixture() {
        let sample = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../build/s1-samples/pcm-44100.wav");
        assert!(validated_sample(sample.to_str().unwrap()).is_ok());
    }

    #[test]
    fn rejects_relative_paths() {
        assert!(validated_sample("pcm-44100.wav").is_err());
    }

    #[test]
    fn rejects_existing_files_outside_fixture_directory() {
        let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        assert!(validated_sample(manifest.to_str().unwrap()).is_err());
    }
}
