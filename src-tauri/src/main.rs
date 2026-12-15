#![windows_subsystem = "windows"]
mod audio_probe;
mod drag_probe;
mod catalog;
mod duration;
mod folder_picker;
mod dedup;
mod extapp;
mod player;
mod desktop;
mod protools;
mod semantic;
mod layer_render;
mod full_wave;
mod audio_tools;
mod audio_index;
mod model_registry;
mod model_download;
mod audio_text;
mod semantic_vector;
mod semantic_eval;
mod visual_analysis;
mod licensing;
mod workbench_jobs;
mod bwf_metadata;
mod multilingual;
mod settings_ops;
mod crash_log;
mod bpm_key;
mod plugins;
mod first_click;
mod storage;
use tauri::Manager;

#[tauri::command]
fn native_info() -> String {
    format!("Rust 原生调用成功\n系统：{} / {}\n版本：{}", std::env::consts::OS, std::env::consts::ARCH, env!("CARGO_PKG_VERSION"))
}

// 版本号走自有命令，不依赖 core:app 权限：界面徽标必须永远有值，而不是退化成「v—」。
#[tauri::command]
fn app_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

fn main() {
    // 2026-12-15：先固定 D:\Apps\sfxtools 五子目录存储布局，再做单实例检查与首次复制迁移；全程不依赖开窗。
    // `--storage-migrate-headless`：只执行引导+单实例检查+迁移后退出（供安装/升级脚本无界面迁移真实数据）。
    let headless = std::env::args().any(|arg| arg == "--storage-migrate-headless");
    let fail = |text: String| -> ! {
        if headless {
            std::process::exit(1);
        }
        desktop::message(&text);
        std::process::exit(0);
    };
    if let Err(error) = storage::bootstrap() {
        fail(format!("无法初始化存储目录：{error}"));
    }
    let _startup=match desktop::startup_guard(){Ok(Some(lock))=>lock,Ok(None)=>std::process::exit(if headless{2}else{0}),Err(e)=>fail(e)};
    if let Err(error) = storage::run_migration() {
        if headless {
            std::process::exit(3);
        }
        desktop::message(&format!("迁移旧版数据失败：{error}\n\n旧数据没有被改动。请先关闭其他正在运行的 SFX Tools 实例后重试。"));
        std::process::exit(0);
    }
    if headless {
        return;
    }
    tauri::Builder::default()
        .setup(|app| {
            let paths = storage::active();
            // 所有可再生缓存统一受设置页「波形图缓存路径」治理；自定义路径下次启动生效。
            let wave_cache = paths.waveforms_dir.clone();
            let audio_text_dir = paths.data_dir.join("audio-text-v1");
            std::fs::create_dir_all(&audio_text_dir)?;
            // 旧版本与新版共用同一素材库；若旧版仍在运行会独占数据库。此时给出可读提示并干净退出，
            // 而不是让 setup 返回错误被 Tauri 以 panic 收尾（表现为双击无反应）。
            let state = match catalog::CatalogState::new(paths.db_path.clone()) {
                Ok(state) => state,
                Err(error) => {
                    desktop::message(&format!("无法打开素材数据库：{error}\n请先关闭其他正在运行的 SFX Tools 实例（含旧版本）后重新启动。"));
                    std::process::exit(0);
                }
            };
            let preheat_catalog = state.clone();
            app.manage(state);
            app.manage(player::PlayerState::new());
            app.manage(full_wave::FullWaveState::new(wave_cache.join("full-wave-v1")));
            app.manage(audio_tools::AudioToolsState::new(paths.clips_dir.join("audio-tools-v1")));
            // 片段/拖拽临时产物统一落在 clips\：处理结果、叠层渲染、选区拖拽临时片段。
            app.manage(audio_tools::ClipDragState::new(paths.clips_dir.join("clip-drag-v1")));
            app.manage(layer_render::LayerRenderState::new(paths.clips_dir.join("layer-renders-v1")));
            app.manage(audio_index::AudioIndexState::new(paths.data_dir.join("audio-index-v1")));
            app.manage(model_registry::ModelRegistryState::new(paths.data_dir.join("model-registry-v1")));
            app.manage(model_download::ModelDownloadState::new(paths.data_dir.join("model-downloads-v1")));
            app.manage(audio_text::AudioTextState::new(audio_text_dir));
            app.manage(semantic_vector::SemanticVectorState::new(paths.data_dir.join("semantic-vector-v1")));
            app.manage(visual_analysis::VisualAnalysisState::new(wave_cache.join("visual-analysis-v1")));
            app.manage(licensing::LicenseState::new(paths.data_dir.join("licensing-v1")));
            app.manage(workbench_jobs::WorkbenchJobsState::new(paths.data_dir.join("library-maintenance-v1")));
            app.manage(semantic::SemanticState::new(paths.data_dir.join("semantic")));
            app.manage(settings_ops::SettingsState::new());
            // 启动后在后台预热默认列表前几十条简化小波形（写入 D:\Apps\sfxtools\waveforms\ 持久缓存），
            // 只入队不阻塞窗口创建；解码闸门保证有前台读取时预热自动让路。
            player::startup_preheat(preheat_catalog);
            // 主窗口不在 tauri.conf.json 里声明：需要先把 WebView2 用户目录指到 data\webview（界面布局/偏好随数据走）。
            let window_config: tauri::utils::config::WindowConfig = serde_json::from_value(serde_json::json!({
                "label": "main",
                "title": "SFX TOOLS",
                "width": 1440,
                "height": 940,
                "minWidth": 760,
                "minHeight": 540
            }))
            .map_err(std::io::Error::other)?;
            std::fs::create_dir_all(&paths.webview_dir)?;
            tauri::WebviewWindowBuilder::from_config(app, &window_config)?
                .data_directory(paths.webview_dir.clone())
                .build()?;
            // 从 Pro Tools 切回时第一下点击只激活窗口、拖不出音频：给宿主与 WebView2 子窗口
            // 挂 WM_MOUSEACTIVATE 子类，让第一次按下既激活窗口又原样交给页面。
            #[cfg(windows)]
            first_click::install_main(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            native_info,
            app_version,
            crash_log::crash_log,
            audio_probe::test_tone,
            audio_probe::decode_sample,
            audio_probe::play_sample,
            drag_probe::drag_sample,
            drag_probe::catalog_drag_out,
            drag_probe::catalog_drag_many,
            drag_probe::catalog_drag_processed,
            drag_probe::audio_clip_drag_out,
            catalog::catalog_preview,
            catalog::catalog_list,
            catalog::catalog_recent,
            catalog::catalog_get_items,
            catalog::catalog_assign_library,
            catalog::library_tools::library_overview,
            catalog::library_tools::library_pin,
            catalog::library_tools::library_pin_color,
            catalog::library_tools::library_playlist_create,
            catalog::library_tools::library_playlist_add,
            catalog::library_tools::catalog_remove_preview,
            catalog::library_tools::catalog_remove_commit,
            catalog::source_ops::source_preview,
            catalog::source_ops::source_commit,
            catalog::source_ops::source_reveal,
            catalog::source_ops::source_copy,
            catalog::catalog_start,
            catalog::catalog_jobs,
            catalog::catalog_cancel,
            catalog::catalog_resume,
            catalog::catalog_folders,
            folder_picker::catalog_pick_folder,
            folder_picker::plugin_pick_file,
            dedup::dedup_probe,
            dedup::dedup_run,
            dedup::dedup_groups,
            dedup::dedup_locate,
            dedup::dedup_remember_exe,
            dedup::dedup_launch_gui,

            extapp::extapp_locate,

            extapp::extapp_remember,

            extapp::extapp_launch,
            folder_picker::settings_pick_folder,
            catalog::catalog_set_favorite,
            catalog::catalog_set_favorite_group,
            catalog::catalog_set_tags,
            catalog::favorite_export::favorite_export_status,
            catalog::favorite_export::favorite_export_run,
            catalog::catalog_check_availability,
            catalog::catalog_prepare_fingerprint,
            catalog::catalog_relocate,
            catalog::catalog_merge_assets,
            bpm_key::analysis_start,
            bpm_key::analysis_status,
            bpm_key::analysis_cancel,
            desktop::catalog_reveal,
            desktop::catalog_copy_paths,
            desktop::open_external,
            desktop::reveal_folder,
            protools::protools_status,
            protools::protools_import_preview,
            semantic::semantic_status,
            semantic::semantic_build,
            semantic::semantic_search,
            semantic::semantic_cancel,
            layer_render::layer_render_start,
            layer_render::layer_render_status,
            layer_render::layer_render_cancel,
            layer_render::layer_render_export,
            player::player_render_preview,
            full_wave::full_wave_start,
            full_wave::full_wave_status,
            full_wave::full_wave_cancel,
            player::player_preview_full_at,
            audio_tools::audio_tools_start,
            audio_tools::audio_tools_status,
            audio_tools::audio_tools_cancel,
            audio_tools::audio_tools_preview,
            audio_tools::audio_tools_export,
            audio_tools::audio_clip_export,
            audio_tools::audio_clip_drag_prepare,
            audio_index::audio_index_start,
            audio_index::audio_index_status,
            audio_index::audio_index_cancel,
            audio_index::audio_index_search,
            model_registry::model_registry_list,
            model_registry::model_registry_verify,
            model_download::model_download_list,
            model_download::model_download_start,
            model_download::model_download_status,
            model_download::model_download_cancel,
            audio_text::audio_text_status,
            audio_text::audio_text_selftest,
            semantic_vector::semantic_vector_build,
            semantic_vector::semantic_vector_status,
            semantic_vector::semantic_vector_cancel,
            semantic_vector::semantic_vector_search_text,
            semantic_vector::semantic_vector_search_audio,
            semantic_eval::semantic_vector_eval,
            semantic_eval::semantic_vector_eval_template,
            visual_analysis::visual_analysis_start,
            visual_analysis::visual_analysis_status,
            visual_analysis::visual_analysis_cancel,
            licensing::licensing_status,
            licensing::licensing_configure_dev,
            licensing::licensing_request,
            licensing::licensing_import_offline,
            workbench_jobs::ucs_suggest,
            workbench_jobs::workbench_job_start,
            workbench_jobs::workbench_job_status,
            workbench_jobs::workbench_job_cancel,
            workbench_jobs::production_capabilities,
            bwf_metadata::bwf_read_metadata,
            bwf_metadata::bwf_write_metadata,
            player::player_load,
            player::player_preview_at,
            player::player_preview_toggle_at,
            player::player_control,
            player::player_status,
            player::player_waveform,
            player::waveform_preheat,
            settings_ops::settings_storage_info,
            settings_ops::settings_storage_set_path,
            settings_ops::settings_clips_dir,
            settings_ops::settings_cache_set_enabled,
            settings_ops::settings_cache_clear,
            settings_ops::settings_temp_clear,
            settings_ops::settings_open_folder,
            settings_ops::settings_cache_pregenerate,
            settings_ops::settings_cache_progress,
            settings_ops::settings_cache_cancel,
            settings_ops::settings_output_devices,
            settings_ops::settings_player_set_device,
            settings_ops::settings_backup_list,
            settings_ops::settings_backup_create,
            plugins::sfx_aaf_import::plugin_sfx_aaf_import_parse,
            plugins::sfx_aaf_import::plugin_sfx_aaf_import_candidates,
            plugins::sfx_aaf_import::plugin_sfx_aaf_import_to_session,
            plugins::sfx_pt_overlay::plugin_sfx_pt_overlay_capabilities,
            plugins::sfx_pt_overlay::plugin_sfx_pt_overlay_spot,
            plugins::sfx_pt_overlay::plugin_sfx_pt_overlay_status,
            plugins::sfx_pt_bouncer::plugin_sfx_pt_bouncer_preview,
            plugins::sfx_pt_bouncer::plugin_sfx_pt_bouncer_run,
            plugins::sfx_pt_bouncer::plugin_sfx_pt_bouncer_cancel,
            plugins::adapter::plugin_adapter_describe,
            plugins::adapter::plugin_adapter_set_flags,
            plugins::adapter::plugin_adapter_invoke
        ])
        .run(tauri::generate_context!())
        .expect("Tauri 启动失败");
}
