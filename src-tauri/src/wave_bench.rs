//! 真实素材波形计时（仅测试，默认忽略）：SFX_WAVE_BENCH_FILES 指向 JSON 列表。
use super::*;
use std::time::Instant;

#[derive(serde::Deserialize)]
struct BenchFile { format: String, size: u64, duration: f64, path: PathBuf }

#[test]
#[ignore]
fn waveform_benchmark_real_library() {
    let files_path = std::env::var("SFX_WAVE_BENCH_FILES").unwrap_or_else(|_| r"D:\Temp\sfx-wave-bench-files.json".into());
    let Ok(raw) = fs::read_to_string(&files_path) else { eprintln!("skip: no bench files at {files_path}"); return; };
    let files: Vec<BenchFile> = serde_json::from_str(&raw).expect("bench json");
    let root = std::env::temp_dir().join(format!("sfx-wave-bench-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    println!("BENCH files={} cache={}", files.len(), root.display());
    let mut total = 0.0f64;
    for f in &files {
        let t = Instant::now();
        let w = analyze_waveform(&f.path, true).unwrap();
        let ms = t.elapsed().as_secs_f64() * 1000.0;
        total += ms;
        println!("FILE decode_mini {:>7.1} ms fmt={} size={:>8} dur={:>5.1}s peaks={} name={}", ms, f.format, f.size, f.duration, w.peaks.len(), f.path.file_name().unwrap_or_default().to_string_lossy());
    }
    println!("SUMMARY decode_mini_total_ms={:.1} avg_ms={:.1} n={}", total, total / files.len() as f64, files.len());
    let t = Instant::now();
    for f in &files { let _ = cached_waveform(&f.path, Some(&root), true).unwrap(); }
    let cold = t.elapsed().as_secs_f64() * 1000.0;
    println!("SUMMARY cold_serial_list_ms={:.1} n={} cache_files={}", cold, files.len(), fs::read_dir(&root).unwrap().count());
    for round in 0..2 {
        let t = Instant::now();
        for f in &files { let _ = cached_waveform(&f.path, Some(&root), true).unwrap(); }
        let warm = t.elapsed().as_secs_f64() * 1000.0;
        println!("SUMMARY warm_serial_round{}_ms={:.1} avg_ms={:.3}", round, warm, warm / files.len() as f64);
    }
    // 2026-12-15 优化后：列表 3 路并发解码（去重/并发闸门）+ 独立冷缓存，验证并行收益。
    let parallel_root = root.join("parallel");
    let t = Instant::now();
    let mut workers = Vec::new();
    for lane in 0..3usize {
        let lane_files: Vec<PathBuf> = files.iter().skip(lane).step_by(3).map(|f| f.path.clone()).collect();
        let dir = parallel_root.clone();
        workers.push(std::thread::spawn(move || {
            for path in lane_files { let _ = cached_waveform_with_priority(&path, Some(&dir), true, WavePriority::Foreground).unwrap(); }
        }));
    }
    for worker in workers { worker.join().unwrap(); }
    let parallel = t.elapsed().as_secs_f64() * 1000.0;
    let parallel_files = fs::read_dir(&parallel_root).map(|dir| dir.count()).unwrap_or(0);
    println!("SUMMARY cold_parallel3_list_ms={:.1} n={} cache_files={}", parallel, files.len(), parallel_files);
    let pick = &files[0];
    let t = Instant::now();
    let full = analyze_waveform(&pick.path, false).unwrap();
    println!("SUMMARY decode_full_first_ms={:.1} peaks={} lanes={}", t.elapsed().as_secs_f64() * 1000.0, full.peaks.len(), full.channel_peaks.len());
    let full_cache = root.join("full");
    let t = Instant::now();
    let _ = cached_waveform(&pick.path, Some(&full_cache), false).unwrap();
    let cold_full = t.elapsed().as_secs_f64() * 1000.0;
    let t = Instant::now();
    let _ = cached_waveform(&pick.path, Some(&full_cache), false).unwrap();
    let warm_full = t.elapsed().as_secs_f64() * 1000.0;
    println!("SUMMARY full_variant_cold_ms={:.1} warm_ms={:.3}", cold_full, warm_full);
    let _ = fs::remove_dir_all(&root);
}
