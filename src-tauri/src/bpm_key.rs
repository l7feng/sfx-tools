//! 音乐库 BPM／调性估算（DSP 内核 + 导入后自动分析 worker）。
//!
//! 内核来自 `D:/Ai-Files/Repos/bpm-key-tools/src-tauri/src/analysis.rs` 的 DSP 分支，
//! 去掉模型引擎（ONNX）相关开关，只保留本地算法；算法口径与本机 BPM Key Tools 一致。
//! - 只用 Rust 原生计算，不引入第三方 FFT/模型依赖，打包体积几乎不增。
//! - BPM：短时能量包络 → 半波整流差分 → 自相关 → 谐波叠加（梳状打分）→ 抛物线插值细化。
//!   刻意不使用 120 BPM 速度先验，避免快歌被拉到 100 附近；无拍点素材明确返回 None。
//! - 调性：1024 点 FFT 幅度谱 → 音级映射（含 ±40 音分调音候选）→ Krumhansl-Kessler 模板相关，
//!   同时给出 top-1 / top-2，供人工复核选第二个候选。
//! - 低置信度直接返回 None（undetermined），不伪造结果。
//!
//! 落库：`assets.bpm / musical_key / bpm_confidence / key_confidence / key_alt / analyzed_at`。
//! 只写资产表，不碰源文件、不写用户标签；人工标签在展示层优先于算法值。

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use rusqlite::{params, Connection};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::DecoderOptions;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

/// 分析用的重采样目标：11.025 kHz 足够覆盖包络与调性基频，且把计算量压到 1/4。
const TARGET_RATE: u32 = 11_025;
/// 包络帧率（帧/秒）。120 Hz 时 120 BPM 的拍间隔约 60 帧，配合插值可达 ±1 BPM。
const ENV_HZ: f64 = 120.0;
/// BPM 搜索范围。
const BPM_MIN: f64 = 40.0;
const BPM_MAX: f64 = 210.0;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisResult {
    pub path: String,
    pub engine: String,
    /// 40–210 之外的估计不可信，直接给 None。
    pub bpm: Option<f64>,
    pub bpm_confidence: f32,
    pub key: Option<String>,
    pub key_top2: Option<String>,
    pub key_confidence: f32,
    pub duration_sec: f64,
    pub sample_rate: u32,
    pub elapsed_ms: u128,
    /// 给界面的可读说明：为什么是 None、做了哪些取舍。
    pub notes: Vec<String>,
}

/// 解码成单声道、重采样到 TARGET_RATE 的 PCM。
fn decode_mono(path: &Path) -> Result<(Vec<f32>, u32, f64), String> {
    decode_mono_at(path, TARGET_RATE)
}

/// 解码成单声道、整数倍抽取到 `target` 附近的 PCM。返回（样本，实际采样率，时长）。
/// 模型引擎用它把音频转成 22.05 kHz WAV 交给外部 runner。
pub(crate) fn decode_mono_at(path: &Path, target: u32) -> Result<(Vec<f32>, u32, f64), String> {
    let file = std::fs::File::open(path).map_err(|e| format!("打开文件失败：{e}"))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| format!("无法解析该音频容器：{e}"))?;
    let mut format = probed.format;
    let track = format
        .default_track()
        .ok_or_else(|| "音频里没有可用轨道".to_string())?;
    let track_id = track.id;
    let source_rate = track.codec_params.sample_rate.unwrap_or(0);
    let codec_params = track.codec_params.clone();
    let mut decoder = symphonia::default::get_codecs()
        .make(&codec_params, &DecoderOptions::default())
        .map_err(|e| format!("该格式暂不支持分析：{e}"))?;

    let mut out: Vec<f32> = Vec::new();
    let mut decim = 1usize;
    let mut decim_acc = 0f64;
    let mut decim_n = 0usize;
    let mut sample_buf: Option<SampleBuffer<f32>> = None;
    let mut rate = source_rate;

    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(SymphoniaError::IoError(err))
                if err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(err) => return Err(format!("读取音频包失败：{err}")),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(buf) => buf,
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(SymphoniaError::IoError(err))
                if err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(err) => return Err(format!("解码失败：{err}")),
        };
        let spec = *decoded.spec();
        let frames = decoded.frames();
        if frames == 0 {
            continue;
        }
        if sample_buf.is_none() {
            if spec.rate > 0 {
                rate = spec.rate;
                decim = ((spec.rate as f64 / target as f64).round() as usize).max(1);
            }
            sample_buf = Some(SampleBuffer::<f32>::new(decoded.capacity() as u64, spec));
        }
        let buffer = sample_buf.as_mut().expect("样本缓冲已初始化");
        buffer.copy_interleaved_ref(decoded);
        let channels = spec.channels.count();
        let samples = buffer.samples();
        for frame in 0..frames {
            let base = frame * channels;
            let mut sum = 0f32;
            for ch in 0..channels {
                sum += samples[base + ch];
            }
            decim_acc += (sum / channels as f32) as f64;
            decim_n += 1;
            if decim_n >= decim {
                out.push((decim_acc / decim as f64) as f32);
                decim_acc = 0.0;
                decim_n = 0;
            }
        }
    }
    if decim_n > 0 {
        out.push((decim_acc / decim_n as f64) as f32);
    }
    if out.is_empty() {
        return Err("没有解码出音频数据".to_string());
    }
    let out_rate = (rate as usize / decim) as u32;
    let duration = out.len() as f64 / out_rate.max(1) as f64;
    Ok((out, out_rate, duration))
}

/// 短时能量包络 → 半波整流差分 → 去慢趋势 → 归一。
fn onset_envelope(samples: &[f32], rate: u32) -> Vec<f32> {
    let hop = ((rate as f64) / ENV_HZ).round().max(1.0) as usize;
    let win = hop * 3;
    if samples.len() <= win {
        return Vec::new();
    }
    let frames = (samples.len() - win) / hop + 1;
    let mut energy = Vec::with_capacity(frames);
    for i in 0..frames {
        let start = i * hop;
        let mut acc = 0f64;
        for s in &samples[start..start + win] {
            acc += (*s as f64) * (*s as f64);
        }
        energy.push((acc / win as f64).sqrt() as f32);
    }
    // 一阶差分并半波整流：只保留「变响」的部分，等同最朴素的 onset strength。
    let mut env = vec![0f32; energy.len()];
    for i in 1..energy.len() {
        let d = energy[i] - energy[i - 1];
        env[i] = if d > 0.0 { d } else { 0.0 };
    }
    // 去掉 1.5 s 尺度的慢趋势，避免整段音量起伏主导自相关。
    let trend_n = (ENV_HZ * 1.5) as usize;
    let mut trend = 0f64;
    let mut out = vec![0f32; env.len()];
    for i in 0..env.len() {
        trend += env[i] as f64;
        if i >= trend_n {
            trend -= env[i - trend_n] as f64;
        }
        let avg = trend / (trend_n.min(i + 1)) as f64;
        let v = env[i] as f64 - avg;
        out[i] = if v > 0.0 { v as f32 } else { 0.0 };
    }
    let max = out.iter().copied().fold(0f32, f32::max);
    if max <= 0.0 {
        return Vec::new();
    }
    // 平稳信号（纯音、稳态噪声、持续长音）几乎没有起音，包络的标准差会非常小；
    // 这种情况不归一化放大，直接返回空包络，交给上层按 undetermined 处理。
    let mean = out.iter().map(|v| *v as f64).sum::<f64>() / out.len() as f64;
    let var = out
        .iter()
        .map(|v| {
            let d = *v as f64 - mean;
            d * d
        })
        .sum::<f64>()
        / out.len() as f64;
    if var.sqrt() < 1e-4 {
        return Vec::new();
    }
    for v in out.iter_mut() {
        *v /= max;
    }
    out
}

/// 归一化自相关：先把包络去均值，避免「平稳信号 r≈1 于所有 lag」的假阳性。
fn autocorrelation(env: &[f32], min_lag: usize, max_lag: usize) -> Vec<f64> {
    let len = env.len();
    let mean = env.iter().map(|v| *v as f64).sum::<f64>() / len.max(1) as f64;
    let mut r = vec![0f64; max_lag + 1];
    for lag in min_lag..=max_lag.min(len.saturating_sub(1)) {
        let n = len - lag;
        if n < 20 {
            continue;
        }
        let mut dot = 0f64;
        let mut e1 = 0f64;
        let mut e2 = 0f64;
        for i in 0..n {
            let a = env[i] as f64 - mean;
            let b = env[i + lag] as f64 - mean;
            dot += a * b;
            e1 += a * a;
            e2 += b * b;
        }
        if e1 > 0.0 && e2 > 0.0 {
            r[lag] = dot / (e1.sqrt() * e2.sqrt());
        }
    }
    r
}

/// 谐波叠加打分：把 lag、2×lag、3×lag 的自相关按 1 / 0.5 / 0.33 加权，
/// 让「真拍间隔」压过它的两倍（减半错误）与三倍。
fn comb_score(r: &[f64], lag: usize) -> f64 {
    let mut score = r.get(lag).copied().unwrap_or(0.0);
    if let Some(v) = r.get(lag * 2) {
        score += 0.5 * v;
    }
    if let Some(v) = r.get(lag * 3) {
        score += 0.33 * v;
    }
    score
}

fn octave_prior(bpm: f64) -> f64 {
    // 只做宽区间偏好：70–185 视为常用区，两侧递减轻罚；不设 120 尖峰。
    if (70.0..=185.0).contains(&bpm) {
        1.0
    } else if bpm < 70.0 {
        (bpm / 70.0).clamp(0.5, 1.0) * 0.9
    } else {
        0.9
    }
}

fn detect_bpm(env: &[f32]) -> (Option<f64>, f32, Vec<String>) {
    let mut notes = Vec::new();
    if env.is_empty() {
        notes.push("未检测到明显起音（纯音或稳态素材），BPM 记为 undetermined".to_string());
        return (None, 0.0, notes);
    }
    if env.len() < 200 {
        notes.push("音频过短，无法估计 BPM".to_string());
        return (None, 0.0, notes);
    }
    let min_lag = ((ENV_HZ * 60.0) / BPM_MAX).round().max(2.0) as usize;
    let max_lag = ((ENV_HZ * 60.0) / BPM_MIN).round() as usize;

    // 稳态素材守卫：先对包络做 ~75 ms 低通（拍点节奏只有 2–8 Hz），再量中段 80% 的偏度。
    // 真拍点是「尖锐、单边」的起音，平滑后仍明显右偏（实测真实律动 1.2–2.5）；
    // 而持续和弦的拍频、铺底长音的起伏接近正弦，偏度在 0 附近（4 s 大三和弦曾被报
    // 156.5 BPM / 0.82，偏度只有 0.29）。偏度过低就判为稳态素材，不给数字。
    let radius = 4usize;
    let n = env.len();
    let mut smooth = env.to_vec();
    for i in 0..n {
        let a = i.saturating_sub(radius);
        let b = (i + radius).min(n - 1);
        let sum: f32 = env[a..=b].iter().sum();
        smooth[i] = sum / (b - a + 1) as f32;
    }
    let lo = n / 10;
    let hi = n - lo;
    let mid = &smooth[lo..hi];
    let mu = mid.iter().map(|v| *v as f64).sum::<f64>() / mid.len() as f64;
    let sd = (mid
        .iter()
        .map(|v| {
            let d = *v as f64 - mu;
            d * d
        })
        .sum::<f64>()
        / mid.len() as f64)
        .sqrt();
    let skew = if sd > 1e-6 {
        mid.iter()
            .map(|v| {
                let d = *v as f64 - mu;
                d * d * d
            })
            .sum::<f64>()
            / mid.len() as f64
            / (sd * sd * sd)
    } else {
        0.0
    };
    notes.push(format!("包络偏度 {:.2}", skew));
    if skew < 0.80 {
        notes.push(format!(
            "包络缺少起音尖峰（偏度 {:.2} < 0.80），判定为持续 / 拍频素材，BPM 记 undetermined",
            skew
        ));
        return (None, 0.0, notes);
    }

    let r = autocorrelation(env, min_lag, max_lag);

    // 在候选 lag 上打分并记录，供八度决策使用。
    let mut best: Option<(usize, f64)> = None;
    for lag in min_lag..=max_lag {
        let bpm = 60.0 * ENV_HZ / lag as f64;
        if !(BPM_MIN..=BPM_MAX).contains(&bpm) {
            continue;
        }
        let score = comb_score(&r, lag) * octave_prior(bpm);
        if best.map_or(true, |(_, s)| score > s) {
            best = Some((lag, score));
        }
    }
    let (lag, score) = match best {
        Some(v) => v,
        None => {
            notes.push("未找到可用拍点周期".to_string());
            return (None, 0.0, notes);
        }
    };

    // 八度检查：比较 lag 与 lag/2、lag×2，取加权后更高者（真拍 vs 倍频）。
    let mut chosen = lag;
    for factor in [0.5f64, 2.0f64] {
        let alt = (lag as f64 * factor).round() as usize;
        if alt < min_lag || alt > max_lag {
            continue;
        }
        let bpm = 60.0 * ENV_HZ / alt as f64;
        let alt_score = comb_score(&r, alt) * octave_prior(bpm);
        if alt_score > score * 1.08 {
            notes.push(format!(
                "八度修正：{} → {} BPM",
                60.0 * ENV_HZ / lag as f64,
                60.0 * ENV_HZ / alt as f64
            ));
            chosen = alt;
            break;
        }
    }

    let peak = r[chosen];
    if peak < 0.30 {
        notes.push(format!(
            "拍点周期性弱（峰值 {:.2}），按 undetermined 处理",
            peak
        ));
        return (None, peak.max(0.0).clamp(0.0, 1.0) as f32, notes);
    }

    // 显著度：峰值要明显高于整个搜索区间的中位数。
    // 持续和弦 / 拍频调制这类素材的自相关在所有 lag 上都偏高，峰值虽不小但没有「独占性」，
    // 只按绝对值放行会得到看似可信的假 BPM，所以这里再要求 peak/median 足够大。
    let mut mid: Vec<f64> = (min_lag..=max_lag)
        .filter(|lag| (*lag as isize - chosen as isize).abs() > 3)
        .map(|lag| r[lag])
        .collect();
    if !mid.is_empty() {
        mid.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let median = mid[mid.len() / 2].max(0.02);
        let ratio = peak / median;
        if ratio < 2.0 {
            notes.push(format!(
                "周期性不突出（峰值 {:.2} 仅为区间中位数 {:.2} 的 {:.1} 倍），按 undetermined 处理",
                peak, median, ratio
            ));
            return (None, peak.max(0.0).clamp(0.0, 1.0) as f32, notes);
        }
    }

    // 抛物线插值，把 lag 从整数帧细化到亚帧，才可能达到 ±1 BPM。
    let refined = if chosen > min_lag && chosen < max_lag {
        let y0 = r[chosen - 1];
        let y1 = r[chosen];
        let y2 = r[chosen + 1];
        let denom = y0 - 2.0 * y1 + y2;
        if denom.abs() > 1e-9 {
            let delta = 0.5 * (y0 - y2) / denom;
            if delta.abs() <= 1.0 {
                chosen as f64 + delta
            } else {
                chosen as f64
            }
        } else {
            chosen as f64
        }
    } else {
        chosen as f64
    };

    let bpm = 60.0 * ENV_HZ / refined;
    notes.push(format!("自相关峰值 {:.2}，包络帧率 {:.0} Hz", peak, ENV_HZ));
    (Some(bpm), peak.max(0.0).clamp(0.0, 1.0) as f32, notes)
}

const KEY_NAMES: [&str; 12] = [
    "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B",
];

/// 调性打分用的音阶权重（比模板相关更好解释，也不依赖某个模板表的排列顺序）。
/// 索引是「相对主音的音级」，尺度内音级给正权重，尺度外给很低的底噪权重。
const MAJOR_WEIGHTS: [f64; 12] = [
    1.00, 0.10, 0.55, 0.10, 0.75, 0.45, 0.10, 0.85, 0.10, 0.50, 0.10, 0.40,
];
const MINOR_WEIGHTS: [f64; 12] = [
    1.00, 0.10, 0.50, 0.78, 0.10, 0.45, 0.10, 0.88, 0.55, 0.10, 0.42, 0.10,
];

/// 把「相对主音」的权重旋转到绝对音级上。
fn rotated(weights: &[f64; 12], tonic: usize) -> [f64; 12] {
    let mut out = [0f64; 12];
    for i in 0..12 {
        out[(i + tonic) % 12] = weights[i];
    }
    out
}

/// 加权匹配度：Σ chroma × weights，再除以权重和（各调一致，可直接比较）。
/// 余弦相似度：chroma 与调性权重向量都按各自模长归一，
/// 这样不同调性之间比的是「形状像不像」，不会被绝对值尺度糊平。
fn fit_score(chroma: &[f64; 12], weights: &[f64; 12]) -> f64 {
    let mut num = 0f64;
    let mut da = 0f64;
    let mut db = 0f64;
    for i in 0..12 {
        num += chroma[i] * weights[i];
        da += chroma[i] * chroma[i];
        db += weights[i] * weights[i];
    }
    if da > 0.0 && db > 0.0 {
        num / (da.sqrt() * db.sqrt())
    } else {
        0.0
    }
}

/// 迭代 radix-2 FFT（自写，避免引入 rustfft 依赖）。
fn fft(re: &mut [f64], im: &mut [f64]) {
    let n = re.len();
    debug_assert!(n.is_power_of_two());
    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2usize;
    while len <= n {
        let angle = -2.0 * std::f64::consts::PI / len as f64;
        let wlen_re = angle.cos();
        let wlen_im = angle.sin();
        let mut i = 0usize;
        while i < n {
            let mut w_re = 1.0f64;
            let mut w_im = 0.0f64;
            for k in 0..len / 2 {
                let u_re = re[i + k];
                let u_im = im[i + k];
                let v_re = re[i + k + len / 2] * w_re - im[i + k + len / 2] * w_im;
                let v_im = re[i + k + len / 2] * w_im + im[i + k + len / 2] * w_re;
                re[i + k] = u_re + v_re;
                im[i + k] = u_im + v_im;
                re[i + k + len / 2] = u_re - v_re;
                im[i + k + len / 2] = u_im - v_im;
                let next_re = w_re * wlen_re - w_im * wlen_im;
                let next_im = w_re * wlen_im + w_im * wlen_re;
                w_re = next_re;
                w_im = next_im;
            }
            i += len;
        }
        len <<= 1;
    }
}

fn detect_key(samples: &[f32], rate: u32) -> (Option<String>, Option<String>, f32, Vec<String>) {
    let mut notes = Vec::new();
    let n_fft = 1024usize;
    let hop = 512usize;
    if samples.len() < n_fft {
        notes.push("音频过短，无法估计调性".to_string());
        return (None, None, 0.0, notes);
    }
    let bin_hz = rate as f64 / n_fft as f64;
    let lo_bin = ((60.0 / bin_hz).ceil() as usize).max(1);
    let hi_bin = ((1600.0 / bin_hz).floor() as usize).min(n_fft / 2);
    // 三个 ±40 音分的调音候选，取「音级聚集度」最高的那个。
    let offsets = [-40.0f64, 0.0, 40.0];
    let mut chroma = [[0f64; 12]; 3];
    let mut window = vec![0f64; n_fft];
    for i in 0..n_fft {
        window[i] = 0.5 - 0.5 * ((2.0 * std::f64::consts::PI * i as f64) / n_fft as f64).cos();
    }

    let mut frames = 0usize;
    let mut re = vec![0f64; n_fft];
    let mut im = vec![0f64; n_fft];
    let mut start = 0usize;
    while start + n_fft <= samples.len() {
        for i in 0..n_fft {
            re[i] = samples[start + i] as f64 * window[i];
            im[i] = 0.0;
        }
        fft(&mut re, &mut im);
        let mut frame_energy = 0f64;
        let mut frame_chroma = [[0f64; 12]; 3];
        for bin in lo_bin..=hi_bin {
            let mag = (re[bin] * re[bin] + im[bin] * im[bin]).sqrt();
            if mag <= 0.0 {
                continue;
            }
            let freq = bin as f64 * bin_hz;
            let midi = 69.0 + 12.0 * (freq / 440.0).log2();
            for (k, off) in offsets.iter().enumerate() {
                let p = midi + off / 100.0;
                let pc = ((p.round() as i64).rem_euclid(12)) as usize;
                // 靠近音级中心的谱峰给更高权重，抑制音级边界噪声。
                let dist = (p - p.round()).abs();
                let weight = mag * (1.0 - dist).max(0.0).powi(2);
                frame_chroma[k][pc] += weight;
                frame_energy += weight;
            }
        }
        if frame_energy > 0.0 {
            for k in 0..3 {
                let sum: f64 = frame_chroma[k].iter().sum();
                if sum > 0.0 {
                    for i in 0..12 {
                        chroma[k][i] += frame_chroma[k][i] / sum;
                    }
                }
            }
            frames += 1;
        }
        start += hop;
    }
    if frames == 0 {
        notes.push("没有可用的分析帧".to_string());
        return (None, None, 0.0, notes);
    }

    // 选聚集度最高（平方和最大）的调音候选。
    let mut best_k = 0usize;
    let mut best_peak = -1.0f64;
    for k in 0..3 {
        let norm: f64 = chroma[k].iter().sum();
        if norm <= 0.0 {
            continue;
        }
        let mut peak = 0f64;
        for i in 0..12 {
            let v = chroma[k][i] / norm;
            peak += v * v;
        }
        if peak > best_peak {
            best_peak = peak;
            best_k = k;
        }
    }
    let norm: f64 = chroma[best_k].iter().sum();
    if norm <= 0.0 {
        notes.push("chroma 为空，按 undetermined 处理".to_string());
        return (None, None, 0.0, notes);
    }
    let mut vec = [0f64; 12];
    for i in 0..12 {
        vec[i] = chroma[best_k][i] / norm;
    }
    // 音级聚集度太低（噪声、无调性素材）就不给结论。
    if best_peak < 0.07 {
        notes.push(format!(
            "音级聚集度低（{:.3}），按 undetermined 处理",
            best_peak
        ));
        return (None, None, 0.0, notes);
    }

    let mut scores: Vec<(f64, usize, bool)> = Vec::new(); // (score, tonic, is_major)
    for tonic in 0..12 {
        scores.push((fit_score(&vec, &rotated(&MAJOR_WEIGHTS, tonic)), tonic, true));
        scores.push((fit_score(&vec, &rotated(&MINOR_WEIGHTS, tonic)), tonic, false));
    }
    scores.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));

    let (c1, t1, major1) = scores[0];
    let (c2, t2, major2) = scores.get(1).copied().unwrap_or((0.0, 0, true));
    let label = |tonic: usize, major: bool| {
        format!(
            "{} {}",
            KEY_NAMES[tonic],
            if major { "major" } else { "minor" }
        )
    };
    notes.push(format!(
        "调音候选 {:+.0} 音分，音级聚集度 {:.3}，匹配度 {:.3}",
        offsets[best_k], best_peak, c1
    ));
    notes.push(format!("次优候选：{}（{:.3}）", label(t2, major2), c2));
    // 置信度用「第一名相对第二名领先多少」，再按音级聚集度缩放。
    let margin = if c1 > 0.0 { (c1 - c2).max(0.0) / c1 } else { 0.0 };
    let conf = (margin * best_peak.sqrt()).clamp(0.0, 1.0) as f32;
    (Some(label(t1, major1)), Some(label(t2, major2)), conf, notes)
}

/// 分析入口：解码 → 起音包络 → BPM → 调性。
pub fn analyze(path: &Path) -> Result<AnalysisResult, String> {
    let started = Instant::now();
    let (samples, rate, duration) = decode_mono(path)?;
    let env = onset_envelope(&samples, rate);
    let (bpm, bpm_conf, mut notes) = detect_bpm(&env);
    let (key, key_top2, key_conf, key_notes) = detect_key(&samples, rate);
    notes.extend(key_notes);

    Ok(AnalysisResult {
        path: path.to_string_lossy().into_owned(),
        engine: "dsp".to_string(),
        bpm: bpm.map(|v| (v * 10.0).round() / 10.0),
        bpm_confidence: bpm_conf,
        key,
        key_top2,
        key_confidence: key_conf,
        duration_sec: duration,
        sample_rate: rate,
        elapsed_ms: started.elapsed().as_millis(),
        notes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::var("BPM_ANALYSIS_TEST_DIR")
            .unwrap_or_else(|_| std::env::temp_dir().to_string_lossy().into_owned());
        let path = PathBuf::from(dir).join(name);
        path
    }

    /// 写一个 16-bit PCM 单声道 WAV。
    fn write_wav(path: &Path, samples: &[f32], rate: u32) {
        let mut data: Vec<u8> = Vec::new();
        let bytes = (samples.len() * 2) as u32;
        data.extend_from_slice(b"RIFF");
        data.extend_from_slice(&(36u32 + bytes).to_le_bytes());
        data.extend_from_slice(b"WAVE");
        data.extend_from_slice(b"fmt ");
        data.extend_from_slice(&16u32.to_le_bytes());
        data.extend_from_slice(&1u16.to_le_bytes());
        data.extend_from_slice(&1u16.to_le_bytes());
        data.extend_from_slice(&rate.to_le_bytes());
        data.extend_from_slice(&(rate * 2).to_le_bytes());
        data.extend_from_slice(&2u16.to_le_bytes());
        data.extend_from_slice(&16u16.to_le_bytes());
        data.extend_from_slice(b"data");
        data.extend_from_slice(&bytes.to_le_bytes());
        for s in samples {
            let v = (s.clamp(-1.0, 1.0) * 32767.0) as i16;
            data.extend_from_slice(&v.to_le_bytes());
        }
        std::fs::write(path, data).unwrap();
    }

    /// 合成「拍点清晰」的素材：每拍一段 30 ms 的衰减脉冲，模拟打点明确的配乐。
    fn click_track(bpm: f64, rate: u32, secs: f64) -> Vec<f32> {
        let total = (rate as f64 * secs) as usize;
        let mut out = vec![0f32; total];
        let period = 60.0 / bpm;
        let burst = (rate as f64 * 0.03) as usize;
        let mut t = 0.0f64;
        while t < secs {
            let start = (t * rate as f64) as usize;
            for i in 0..burst {
                if start + i >= total {
                    break;
                }
                let env = 1.0 - (i as f64 / burst as f64);
                let phase = 2.0 * std::f64::consts::PI * 500.0 * (i as f64 / rate as f64);
                out[start + i] += (env * phase.sin()) as f32 * 0.8;
            }
            t += period;
        }
        out
    }

    /// 合成三和弦，用于检查调性模板是否给出正确的 top-1。
    fn triad(root_hz: f64, third_hz: f64, fifth_hz: f64, rate: u32, secs: f64) -> Vec<f32> {
        let total = (rate as f64 * secs) as usize;
        let mut out = vec![0f32; total];
        for i in 0..total {
            let t = i as f64 / rate as f64;
            let v = (2.0 * std::f64::consts::PI * root_hz * t).sin()
                + (2.0 * std::f64::consts::PI * third_hz * t).sin()
                + (2.0 * std::f64::consts::PI * fifth_hz * t).sin();
            out[i] = (v / 3.0) as f32;
        }
        out
    }

    #[test]
    fn bpm_of_click_track_120() {
        let path = scratch("bpm120.wav");
        let rate = 44_100;
        write_wav(&path, &click_track(120.0, rate, 12.0), rate);
        let r = analyze(&path).unwrap();
        let bpm = r.bpm.expect("应给出 BPM");
        assert!((bpm - 120.0).abs() <= 1.5, "120 BPM 实测 {bpm}");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn bpm_of_click_track_fast() {
        let path = scratch("bpm150.wav");
        let rate = 44_100;
        write_wav(&path, &click_track(150.0, rate, 12.0), rate);
        let r = analyze(&path).unwrap();
        let bpm = r.bpm.expect("应给出 BPM");
        assert!((bpm - 150.0).abs() <= 1.5, "150 BPM 实测 {bpm}");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn key_of_c_major_triad() {
        let path = scratch("cmajor.wav");
        let rate = 44_100;
        write_wav(&path, &triad(261.63, 329.63, 391.99, rate, 6.0), rate);
        let r = analyze(&path).unwrap();
        let key = r.key.expect("应给出调性");
        assert!(key.starts_with('C') && key.ends_with("major"), "C 大三和弦实测 {key}");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn sustained_chord_has_no_bpm() {
        // 4 s 稳态大三和弦曾被报 156.5 BPM（置信 0.82）：三音拍频在包络里凑出假周期。
        // 回归要求：持续和弦不给出 BPM，调性仍要判对。
        let path = scratch("chord-steady.wav");
        let rate = 44_100;
        write_wav(&path, &triad(261.63, 329.63, 391.99, rate, 4.0), rate);
        let r = analyze(&path).unwrap();
        assert!(r.bpm.is_none(), "稳态和弦不应给 BPM，实测 {:?}", r.bpm);
        let key = r.key.expect("调性仍应给出");
        assert!(key.starts_with('C'), "C 大三和弦实测 {key}");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn noise_is_undetermined() {
        let path = scratch("noise.wav");
        let rate = 44_100;
        let mut seed = 12345u64;
        let samples: Vec<f32> = (0..(rate as usize * 6))
            .map(|_| {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                ((seed >> 33) as f32 / u32::MAX as f32 - 0.5) * 2.0 * 0.3
            })
            .collect();
        write_wav(&path, &samples, rate);
        let r = analyze(&path).unwrap();
        assert!(r.bpm.is_none() || r.bpm_confidence < 0.4, "白噪声 BPM 置信度 {:?}", r.bpm);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn steady_tone_has_no_bpm() {
        let path = scratch("steady.wav");
        let rate = 44_100;
        let total = (rate as f64 * 6.0) as usize;
        let samples: Vec<f32> = (0..total)
            .map(|i| {
                let t = i as f64 / rate as f64;
                (0.4 * (2.0 * std::f64::consts::PI * 440.0 * t).sin()) as f32
            })
            .collect();
        write_wav(&path, &samples, rate);
        let r = analyze(&path).unwrap();
        assert!(r.bpm.is_none(), "纯音不应给出 BPM，实测 {:?}", r.bpm);
        let _ = std::fs::remove_file(path);
    }
}

// ---------------------------------------------------------------------------
// 导入后自动分析：单线程后台 worker，进度可查、可取消，只改 assets 表。
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all="camelCase")]
pub struct AnalysisStatus {
    pub running: bool,
    pub total: u64,
    pub done: u64,
    pub failed: u64,
    pub current: Option<String>,
    pub finished_at: Option<String>,
}

fn progress()->&'static Mutex<AnalysisStatus>{
    static PROGRESS:OnceLock<Mutex<AnalysisStatus>>=OnceLock::new();
    PROGRESS.get_or_init(||Mutex::new(AnalysisStatus::default()))
}
fn cancel_token()->&'static Arc<AtomicBool>{
    static CANCEL:OnceLock<Arc<AtomicBool>>=OnceLock::new();
    CANCEL.get_or_init(||Arc::new(AtomicBool::new(false)))
}
fn timestamp()->String{SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos().to_string()}
fn lock_status()->std::sync::MutexGuard<'static,AnalysisStatus>{progress().lock().unwrap_or_else(|poisoned|poisoned.into_inner())}

pub fn status()->AnalysisStatus{lock_status().clone()}
pub fn cancel(){cancel_token().store(true,Ordering::SeqCst);}

/// 把某个库里尚未分析的素材排进后台队列；已有任务在跑时直接返回，不叠加。
pub fn enqueue(db:PathBuf,library:&str,root:Option<String>)->Result<(),String>{
    let library=match library{"sound"|"music"=>library.to_string(),_=>return Err("素材库只能是sound（音效库）或music（音乐库）。".into())};
    {
        let mut current=lock_status();
        if current.running{return Ok(());}
        *current=AnalysisStatus{running:true,..AnalysisStatus::default()};
    }
    cancel_token().store(false,Ordering::SeqCst);
    let token=cancel_token().clone();
    std::thread::Builder::new().name("bpm-key-analysis".into()).spawn(move||{
        let result=run(&db,&library,root.as_deref(),&token);
        let mut current=lock_status();
        current.running=false;
        current.current=None;
        if let Err(message)=result{current.failed+=1;current.current=Some(message);}
        current.finished_at=Some(timestamp());
    }).map_err(|e|{lock_status().running=false;format!("无法启动分析线程：{e}")})?;
    Ok(())
}

fn run(db:&Path,library:&str,root:Option<&str>,cancel:&AtomicBool)->Result<(),String>{
    let conn=Connection::open(db).map_err(|e|e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(10)).map_err(|e|e.to_string())?;
    let prefix=root.map(|value|{let mut text=value.to_string();if !text.ends_with(std::path::MAIN_SEPARATOR){text.push(std::path::MAIN_SEPARATOR);}text});
    let mut targets=Vec::new();
    {
        let mut stmt=conn.prepare("SELECT a.id,a.path FROM assets a JOIN asset_libraries l ON l.asset_id=a.id AND l.library=?1 WHERE a.analyzed_at IS NULL AND (?2 IS NULL OR substr(a.path,1,length(?2))=?2) ORDER BY a.path LIMIT 20000").map_err(|e|e.to_string())?;
        let rows=stmt.query_map(params![library,prefix],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).map_err(|e|e.to_string())?;
        for row in rows{targets.push(row.map_err(|e|e.to_string())?);}
    }
    lock_status().total=targets.len() as u64;
    let mut failed=0u64;
    for (index,(id,path)) in targets.iter().enumerate(){
        if cancel.load(Ordering::SeqCst){break;}
        lock_status().current=Some(path.clone());
        match analyze(Path::new(path)){
            Ok(result)=>{
                conn.execute("UPDATE assets SET bpm=?2,musical_key=?3,bpm_confidence=?4,key_confidence=?5,key_alt=?6,analyzed_at=?7 WHERE id=?1",
                    params![id,result.bpm,result.key,result.bpm_confidence,result.key_confidence,result.key_top2,timestamp()]).map_err(|e|e.to_string())?;
            }
            Err(_error)=>{
                failed+=1;
                // 读不了的素材也记一次，避免每次导入都反复重试同一批坏文件。
                conn.execute("UPDATE assets SET analyzed_at=?2 WHERE id=?1",params![id,timestamp()]).map_err(|e|e.to_string())?;
            }
        }
        let mut current=lock_status();
        current.done=index as u64+1;
        current.failed=failed;
    }
    Ok(())
}

#[tauri::command]
pub async fn analysis_status()->Result<AnalysisStatus,String>{Ok(status())}
/// 手动补齐：整库排队，只处理还没分析过的素材。
#[tauri::command]
pub async fn analysis_start(state:tauri::State<'_,crate::catalog::CatalogState>,library:Option<String>)->Result<(),String>{
    let db=state.database_path();
    enqueue(db,library.as_deref().unwrap_or("music"),None)
}
#[tauri::command]
pub async fn analysis_cancel()->Result<(),String>{cancel();Ok(())}

#[cfg(test)]
mod worker_tests {
    use super::*;
    use std::fs;

    /// 16-bit PCM 单声道 WAV，与内核测试同口径。
    fn write_click(path:&Path,bpm:f64,rate:u32,secs:f64){
        let total=(rate as f64*secs) as usize;let period=60.0/bpm;let burst=(rate as f64*0.03) as usize;
        let mut samples=vec![0f32;total];let mut t=0.0f64;
        while t<secs{let start=(t*rate as f64) as usize;for i in 0..burst{if start+i>=total{break;}let env=1.0-(i as f64/burst as f64);let phase=2.0*std::f64::consts::PI*500.0*(i as f64/rate as f64);samples[start+i]+=(env*phase.sin()) as f32*0.8;}t+=period;}
        let mut data:Vec<u8>=Vec::new();let bytes=(samples.len()*2) as u32;
        data.extend_from_slice(b"RIFF");data.extend_from_slice(&(36u32+bytes).to_le_bytes());data.extend_from_slice(b"WAVE");
        data.extend_from_slice(b"fmt ");data.extend_from_slice(&16u32.to_le_bytes());data.extend_from_slice(&1u16.to_le_bytes());
        data.extend_from_slice(&1u16.to_le_bytes());data.extend_from_slice(&rate.to_le_bytes());data.extend_from_slice(&(rate*2).to_le_bytes());
        data.extend_from_slice(&2u16.to_le_bytes());data.extend_from_slice(&16u16.to_le_bytes());
        data.extend_from_slice(b"data");data.extend_from_slice(&bytes.to_le_bytes());
        for s in &samples{let v=(s.clamp(-1.0,1.0)*32767.0) as i16;data.extend_from_slice(&v.to_le_bytes());}
        fs::write(path,data).unwrap();
    }

    /// 建一个最小目录库：assets 表只留 worker 需要的列，模拟 scan 后的待分析记录。
    fn scratch_db(tag:&str)->(PathBuf,PathBuf){
        let root=std::env::temp_dir().join(format!("sfx-bpm-{tag}-{}",std::process::id()));
        let _=fs::remove_dir_all(&root);fs::create_dir_all(root.join("audio")).unwrap();
        let db=root.join("catalog.sqlite");
        let conn=Connection::open(&db).unwrap();
        conn.execute_batch("CREATE TABLE assets(id TEXT PRIMARY KEY,path TEXT NOT NULL,bpm REAL,musical_key TEXT,bpm_confidence REAL,key_confidence REAL,key_alt TEXT,analyzed_at TEXT);
            CREATE TABLE asset_libraries(asset_id TEXT NOT NULL,library TEXT NOT NULL);").unwrap();
        (root,db)
    }

    #[test]
    fn worker_fills_bpm_and_key_and_never_touches_other_libraries(){
        let (root,db)=scratch_db("fill");
        let hit=root.join("audio").join("click.wav");write_click(&hit,120.0,44_100,12.0);
        let other=root.join("audio").join("other.wav");write_click(&other,140.0,44_100,8.0);
        let conn=Connection::open(&db).unwrap();
        conn.execute("INSERT INTO assets(id,path) VALUES('a',?1)",[hit.to_string_lossy().to_string()]).unwrap();
        conn.execute("INSERT INTO assets(id,path) VALUES('b',?1)",[other.to_string_lossy().to_string()]).unwrap();
        conn.execute("INSERT INTO asset_libraries(asset_id,library) VALUES('a','music')",[]).unwrap();
        conn.execute("INSERT INTO asset_libraries(asset_id,library) VALUES('b','sound')",[]).unwrap();
        run(&db,"music",None,&AtomicBool::new(false)).unwrap();
        let (bpm,key,stamp):(Option<f64>,Option<String>,Option<String>)=conn.query_row("SELECT bpm,musical_key,analyzed_at FROM assets WHERE id='a'",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        assert!(bpm.is_some(),"打点素材应给出 BPM");
        assert!((bpm.unwrap()-120.0).abs()<=2.0,"实测 {bpm:?}");
        assert!(key.is_some(),"调性应给出候选");
        assert!(stamp.is_some(),"应记录分析时间");
        let untouched:Option<String>=conn.query_row("SELECT analyzed_at FROM assets WHERE id='b'",[],|r|r.get(0)).unwrap();
        assert!(untouched.is_none(),"音效库记录不该被音乐库分析碰到");
        drop(conn);
        let _=fs::remove_dir_all(&root);
    }

    #[test]
    fn worker_marks_unreadable_files_so_they_are_not_retried(){
        let (root,db)=scratch_db("broken");
        let broken=root.join("audio").join("broken.wav");fs::write(&broken,b"not a wav").unwrap();
        let conn=Connection::open(&db).unwrap();
        conn.execute("INSERT INTO assets(id,path) VALUES('x',?1)",[broken.to_string_lossy().to_string()]).unwrap();
        conn.execute("INSERT INTO asset_libraries(asset_id,library) VALUES('x','music')",[]).unwrap();
        run(&db,"music",None,&AtomicBool::new(false)).unwrap();
        let stamp:Option<String>=conn.query_row("SELECT analyzed_at FROM assets WHERE id='x'",[],|r|r.get(0)).unwrap();
        assert!(stamp.is_some(),"坏文件也要记一次，避免每次导入重试");
        drop(conn);
        let _=fs::remove_dir_all(&root);
    }
}
