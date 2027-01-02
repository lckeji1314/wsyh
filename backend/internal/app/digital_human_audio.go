package app

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

type NarrationPause struct {
	StartSample int64 `json:"startSample"`
	EndSample   int64 `json:"endSample"`
}

// 所有区间都用首条音频流的原采样率、每声道样本序号和左闭右开边界。
// Peaks 每 20ms 一格，最后不足一格也保留。Pauses 是停顿候选，不是发音时间戳。
type NarrationAnalysis struct {
	ResourceID   string           `json:"resourceId"`
	Fingerprint  string           `json:"fingerprint"`
	SampleRate   int              `json:"sampleRate"`
	TotalSamples int64            `json:"totalSamples"`
	Peaks        []float32        `json:"peaks"`
	Pauses       []NarrationPause `json:"pauses"`
	Silent       bool             `json:"silent"`
}

const (
	narrationWindowsPerSecond = 50
	narrationWaveHeaderSize   = 44
)

// 包括临时文件和切片写入，防止同时分析多份长音频耗尽后端容器。
var narrationAudioSlots = make(chan struct{}, 2)

func (s *Service) AnalyzeNarrationAudio(ctx context.Context, userID, resourceID string) (*NarrationAnalysis, error) {
	result, _, err := s.processNarrationAudio(ctx, userID, resourceID, "", nil)
	return result, err
}

func (s *Service) sliceNarrationAudio(ctx context.Context, userID, resourceID, fingerprint string, boundaries []int64) (*NarrationAnalysis, []string, error) {
	if fingerprint == "" || len(boundaries) < 2 || len(boundaries) > 301 || boundaries[0] != 0 {
		return nil, nil, BadAuthRequest("请先分析原配音，再提交完整的分段范围")
	}
	for i := 1; i < len(boundaries); i++ {
		if boundaries[i] <= boundaries[i-1] {
			return nil, nil, BadAuthRequest("切点须按时间递增，不能重合")
		}
	}
	return s.processNarrationAudio(ctx, userID, resourceID, fingerprint, boundaries)
}

// 供报价、分发和恢复快速检查。远程文件在实际读取时还要与响应的强 ETag 比对。
func (s *Service) narrationAudioFingerprint(userID, resourceID string) (string, error) {
	_, version, err := s.narrationSource(userID, resourceID)
	return version, err
}

func (s *Service) narrationSource(userID, resourceID string) (*model.Resource, string, error) {
	if strings.TrimSpace(userID) == "" || strings.TrimSpace(resourceID) == "" {
		return nil, "", BadAuthRequest("请选择本人已上传的音频")
	}
	r, err := s.repo.ResourceForUser(userID, resourceID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, "", NotFound("音频已删除或不属于当前账号")
	}
	if err != nil {
		return nil, "", err
	}
	if r.UserID != userID || r.Status != model.ResourceStatusReady || r.Kind != "audio" ||
		!strings.HasPrefix(r.MimeType, "audio/") || r.Size <= 0 || r.ObjectKey == "" {
		return nil, "", BadAuthRequest("音频未就绪或类型不正确")
	}
	// 不使用前端填报的时长，后台补齐媒体信息不应导致切点失效。
	var modified int64
	if r.Provider == "local" {
		if !filepath.IsLocal(filepath.FromSlash(r.ObjectKey)) {
			return nil, "", BadAuthRequest("本地音频位置无效")
		}
		stat, err := os.Lstat(s.resourceObjectPath(r.ObjectKey))
		if err != nil || !stat.Mode().IsRegular() || stat.Size() != r.Size {
			return nil, "", audioReviewError("audio_duration_unverified", "本地音频缺失或不完整")
		}
		modified = stat.ModTime().UnixNano()
	} else if strings.Trim(r.ETag, "\" ") == "" || strings.HasPrefix(r.ETag, "W/") {
		return nil, "", audioReviewError("audio_duration_unverified", "无法核实远程音频版本，请重新上传")
	}
	version := creationHash([]any{userID, r.ID, r.ObjectID, r.Provider, r.StorageSettingID, r.Endpoint,
		r.Bucket, r.ObjectKey, r.Size, r.ContentSHA256, r.ETag, modified})
	return r, version, nil
}

func (s *Service) narrationInput(ctx context.Context, r *model.Resource, dir string) (string, error) {
	if r.Provider == "local" {
		return s.resourceObjectPath(r.ObjectKey), nil
	}
	stream, err := s.openResourceRange(r.UserID, r, "")
	if err != nil {
		return "", WrapAppError(503, "无法读取原配音，请稍后重试", err)
	}
	defer stream.Body.Close()
	if stream.StatusCode != http.StatusOK || stream.ContentRange != "" ||
		stream.ContentLength >= 0 && stream.ContentLength != r.Size ||
		strings.Trim(stream.ETag, "\"") != strings.Trim(r.ETag, "\"") {
		return "", audioReviewError("audio_duration_unverified", "远程音频与上传版本不一致")
	}
	stop := context.AfterFunc(ctx, func() { _ = stream.Body.Close() })
	defer stop()
	path := filepath.Join(dir, "source")
	f, err := os.Create(path)
	if err != nil {
		return "", err
	}
	n, readErr := io.Copy(f, io.LimitReader(stream.Body, r.Size+1))
	if err := errors.Join(readErr, f.Close()); err != nil || n != r.Size {
		return "", audioReviewError("audio_duration_unverified", "未能完整读取原配音")
	}
	return path, nil
}

func (s *Service) processNarrationAudio(ctx context.Context, userID, resourceID, expected string, cuts []int64) (*NarrationAnalysis, []string, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	select {
	case narrationAudioSlots <- struct{}{}:
		defer func() { <-narrationAudioSlots }()
	default:
		return nil, nil, NewAppError(429, "配音处理正忙，请稍后重试")
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	r, version, err := s.narrationSource(userID, resourceID)
	if err != nil {
		return nil, nil, err
	}
	if expected != "" && expected != version {
		return nil, nil, NewAppError(409, "原配音已变化，请重新分析")
	}
	dir, err := os.MkdirTemp("", "yingce-narration-*")
	if err != nil {
		return nil, nil, err
	}
	defer os.RemoveAll(dir)
	path, err := s.narrationInput(ctx, r, dir)
	if err != nil {
		return nil, nil, err
	}
	var pcm *os.File
	if cuts != nil {
		pcm, err = os.Create(filepath.Join(dir, "samples"))
		if err != nil {
			return nil, nil, err
		}
		defer pcm.Close()
		if _, err := pcm.Seek(narrationWaveHeaderSize, io.SeekStart); err != nil {
			return nil, nil, err
		}
	}
	a := &NarrationAnalysis{ResourceID: r.ID, Fingerprint: version, Pauses: []NarrationPause{}}
	channels, err := decodeNarration(ctx, path, pcm, a)
	if err != nil {
		return nil, nil, err
	}
	current, err := s.narrationAudioFingerprint(userID, resourceID)
	if err != nil {
		return nil, nil, err
	}
	if current != version {
		return nil, nil, NewAppError(409, "分析期间原配音发生变化，请重新分析")
	}
	if cuts == nil {
		return a, nil, nil
	}
	if cuts[len(cuts)-1] != a.TotalSamples {
		return nil, nil, BadAuthRequest("分段未覆盖完整配音，请重新分析并检查末尾切点")
	}
	if a.Silent {
		return nil, nil, BadAuthRequest("配音全程无声，请选择有声文件")
	}
	if len(cuts) == 2 && r.DurationMs == (a.TotalSamples*1000+int64(a.SampleRate)-1)/int64(a.SampleRate) {
		return a, []string{r.ID}, nil
	}
	ids, err := s.storeNarrationClips(ctx, userID, a, channels, pcm, cuts)
	if err != nil {
		return nil, nil, err
	}
	return a, ids, nil
}

// AAC-LC 在 MP4 内的最后一包可能只声明部分有效采样，解码器仍输出整个
// 1024 样本帧。只有时间基、包序列、尾包及完整解码结果一致时才扣掉填充。
type narrationAACTail struct {
	rate    int
	samples int64
	padding int64
}

func probeNarrationAACTail(ctx context.Context, path string) narrationAACTail {
	f, err := os.Open(path)
	if err != nil {
		return narrationAACTail{}
	}
	var head [8]byte
	_, err = io.ReadFull(f, head[:])
	f.Close()
	if err != nil || string(head[4:]) != "ftyp" {
		return narrationAACTail{}
	}
	// 限制读取的包数，超长文件或未知格式一律沿用完整 PCM 时钟。
	cmd := hideCommandWindow(exec.CommandContext(ctx, "ffprobe", "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", "mov",
		"-select_streams", "a:0", "-read_intervals", "%+#57000", "-show_entries", "packet=pts,duration:stream=codec_name,profile,codec_tag_string,sample_rate,time_base,start_pts,duration_ts,nb_frames", "-of", "compact=p=1:nk=0", path))
	out, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return narrationAACTail{}
	}
	tail := readNarrationAACTail(out)
	_, drainErr := io.Copy(io.Discard, out)
	if err := cmd.Wait(); err != nil || drainErr != nil {
		return narrationAACTail{}
	}
	return tail
}

func readNarrationAACTail(r io.Reader) narrationAACTail {
	var next, count int64
	var last int64
	scanner := bufio.NewScanner(r)
	for scanner.Scan() {
		fields := strings.Split(scanner.Text(), "|")
		values := make(map[string]string, len(fields))
		for _, field := range fields[1:] {
			if k, v, ok := strings.Cut(field, "="); ok {
				values[k] = v
			}
		}
		switch fields[0] {
		case "packet":
			pts, err := strconv.ParseInt(values["pts"], 10, 64)
			duration, e := strconv.ParseInt(values["duration"], 10, 64)
			if err != nil || e != nil || duration < 1 || duration > 1024 || count >= 57000 {
				return narrationAACTail{}
			}
			if count == 0 && pts == -1024 && duration == 1024 {
				count++
				continue
			}
			if pts != next || (last != 0 && last != 1024) {
				return narrationAACTail{}
			}
			count++
			last = duration
			next += duration
		case "stream":
			rate, err := strconv.Atoi(values["sample_rate"])
			if err != nil || rate <= 0 || rate > 192000 || values["codec_name"] != "aac" || values["profile"] != "LC" || values["codec_tag_string"] != "mp4a" ||
				values["time_base"] != "1/"+strconv.Itoa(rate) || values["start_pts"] != "0" || values["nb_frames"] != strconv.FormatInt(count, 10) ||
				values["duration_ts"] != strconv.FormatInt(next, 10) || last <= 0 || last >= 1024 {
				return narrationAACTail{}
			}
			return narrationAACTail{rate: rate, samples: next, padding: 1024 - last}
		}
	}
	return narrationAACTail{}
}

func decodeNarration(ctx context.Context, path string, pcm *os.File, a *NarrationAnalysis) (int, error) {
	bin, err := renderFfmpegBinary()
	if err != nil {
		return 0, NewAppError(503, "分析配音需要 FFmpeg")
	}
	probeCtx, finishProbe := context.WithTimeout(ctx, mediaProbeTimeout)
	tail := probeNarrationAACTail(probeCtx, path)
	finishProbe()
	ctx, cancel := context.WithTimeout(ctx, mediaProbeTimeout)
	defer cancel()
	// 与计费测量一样完整解码，按解码样本计时。管道 WAV 让采样率与样本出自同一次解码，
	// 无需信任原容器时长，也避免每段重复 seek 到压缩帧或引入编码器延迟。
	cmd := hideCommandWindow(exec.CommandContext(ctx, bin, "-nostdin", "-v", "error", "-xerror",
		"-protocol_whitelist", "file", "-format_whitelist", "wav,mp3,flac,ogg,mov,matroska,webm,aac,aiff,amr,ac3,caf",
		"-threads", "1", "-filter_threads", "1", "-i", path, "-map", "0:a:0", "-map_metadata", "-1",
		"-vn", "-sn", "-dn", "-af", "asetpts=N/SR/TB", "-c:a", "pcm_s16le", "-bitexact", "-f", "wav", "pipe:1"))
	out, err := cmd.StdoutPipe()
	if err != nil {
		return 0, err
	}
	if err := cmd.Start(); err != nil {
		return 0, WrapAppError(503, "无法启动配音分析，请检查 FFmpeg", err)
	}
	channels, readErr := readNarrationPCM(bufio.NewReaderSize(out, 64<<10), pcm, a, tail)
	expired := ctx.Err()
	if readErr != nil {
		cancel()
	}
	waitErr := cmd.Wait()
	if expired != nil {
		return 0, WrapAppError(503, "配音分析超时或已取消", expired)
	}
	if readErr != nil {
		return 0, readErr
	}
	if waitErr != nil {
		return 0, audioReviewError("audio_duration_unverified", "配音内容损坏或无法完整解码")
	}
	return channels, nil
}

// FFmpeg 写给管道的 data 标称长度可为 0xffffffff，实际长度只按 EOF 计。
func readNarrationPCM(in io.Reader, pcm *os.File, a *NarrationAnalysis, tail narrationAACTail) (int, error) {
	bad := audioReviewError("audio_duration_unverified", "无法解码完整配音，请检查音频格式")
	var header [36]byte
	if _, err := io.ReadFull(in, header[:]); err != nil || string(header[:4]) != "RIFF" || string(header[8:16]) != "WAVEfmt " {
		return 0, bad
	}
	le := binary.LittleEndian
	fmtLen := le.Uint32(header[16:])
	channels := int(le.Uint16(header[22:]))
	rate := int(le.Uint32(header[24:]))
	if fmtLen < 16 || fmtLen > 128 || rate < narrationWindowsPerSecond || rate > 192000 ||
		channels < 1 || channels > 2 || le.Uint16(header[34:]) != 16 {
		return 0, BadAuthRequest("请上传采样率不超过 192 kHz 的单声道或双声道配音")
	}
	if _, err := io.CopyN(io.Discard, in, int64(fmtLen-16)); err != nil {
		return 0, bad
	}
	for {
		var chunk [8]byte
		if _, err := io.ReadFull(in, chunk[:]); err != nil {
			return 0, bad
		}
		if string(chunk[:4]) == "data" {
			break
		}
		size := int64(le.Uint32(chunk[4:]))
		if size > 65536 {
			return 0, bad
		}
		if _, err := io.CopyN(io.Discard, in, size+size%2); err != nil {
			return 0, bad
		}
	}
	a.SampleRate = rate
	stride := 2 * channels
	full := in
	if tail.rate == rate {
		in = io.LimitReader(full, tail.samples*int64(stride))
	}
	window := make([]byte, stride*(rate/narrationWindowsPerSecond+1))
	var energy []float64
	var maxPeak int
	var dst *bufio.Writer
	if pcm != nil {
		dst = bufio.NewWriterSize(pcm, 64<<10)
	}
	for {
		// 以累计位置作差，避免 22050、11025 等采样率逐窗取整造成偏移。
		end := (len(energy) + 1) * rate / narrationWindowsPerSecond
		n, err := io.ReadFull(in, window[:(end-int(a.TotalSamples))*stride])
		if err == io.EOF {
			break
		}
		if err != nil && err != io.ErrUnexpectedEOF || n%stride != 0 {
			return 0, bad
		}
		a.TotalSamples += int64(n / stride)
		if a.TotalSamples > int64(rate)*300 {
			return 0, BadAuthRequest("本次数字人配音最长 300 秒，请缩短音频")
		}
		if dst != nil {
			if _, err := dst.Write(window[:n]); err != nil {
				return 0, err
			}
		}
		var sum int64
		var peak int
		for i := 0; i < n; i += 2 {
			v := int(int16(le.Uint16(window[i:])))
			peak = max(peak, v, -v)
			sum += int64(v) * int64(v)
		}
		maxPeak = max(maxPeak, peak)
		a.Peaks = append(a.Peaks, float32(peak)/32768)
		energy = append(energy, math.Sqrt(float64(sum)/float64(n/2))/32768)
		if err == io.ErrUnexpectedEOF {
			break
		}
	}
	if tail.rate == rate {
		paddedBytes := tail.padding * int64(stride)
		extra, err := io.Copy(io.Discard, io.LimitReader(full, paddedBytes+1))
		if err != nil || a.TotalSamples != tail.samples || (extra != 0 && extra != paddedBytes) {
			return 0, audioReviewError("audio_duration_unverified", "AAC 尾包与解码时长不符，请重新导出音频")
		}
	}
	if dst != nil {
		if err := dst.Flush(); err != nil {
			return 0, err
		}
	}
	if a.TotalSamples == 0 {
		return 0, bad
	}
	a.Silent = maxPeak <= 3 // 容许 16 位量化抖动
	if !a.Silent {
		a.findPauses(energy)
	}
	return channels, nil
}

// 低分位估计噪声底，上分位限制相对阈值。持续声音没有明显动态范围时不制造假停顿。
// 仅标记连续至少 120ms 的低能量区间，不自动移除静音或改动原轨。
func (a *NarrationAnalysis) findPauses(energy []float64) {
	sorted := append([]float64(nil), energy...)
	sort.Float64s(sorted)
	floor := sorted[len(sorted)/10]
	voice := max(sorted[9*len(sorted)/10], sorted[len(sorted)-1]*0.1)
	threshold := min(0.04, voice*0.25, max(0.001, floor*2))
	sample := func(frame int) int64 {
		return min(a.TotalSamples, int64(frame)*int64(a.SampleRate)/narrationWindowsPerSecond)
	}
	for i := 0; i < len(energy); {
		if energy[i] > threshold {
			i++
			continue
		}
		start := i
		for i < len(energy) && energy[i] <= threshold {
			i++
		}
		from, to := sample(start), sample(i)
		if (to-from)*1000 >= int64(a.SampleRate)*120 {
			a.Pauses = append(a.Pauses, NarrationPause{StartSample: from, EndSample: to})
		}
	}
}

func narrationWaveHeader(rate, channels int, size int64) []byte {
	b := make([]byte, narrationWaveHeaderSize)
	le := binary.LittleEndian
	copy(b, "RIFF")
	le.PutUint32(b[4:], uint32(size+36))
	copy(b[8:], "WAVEfmt ")
	le.PutUint32(b[16:], 16)
	le.PutUint16(b[20:], 1)
	le.PutUint16(b[22:], uint16(channels))
	le.PutUint32(b[24:], uint32(rate))
	le.PutUint32(b[28:], uint32(rate*channels*2))
	le.PutUint16(b[32:], uint16(channels*2))
	le.PutUint16(b[34:], 16)
	copy(b[36:], "data")
	le.PutUint32(b[40:], uint32(size))
	return b
}

func (s *Service) storeNarrationClips(ctx context.Context, userID string, a *NarrationAnalysis, channels int, pcm *os.File, cuts []int64) ([]string, error) {
	ids := make([]string, 0, len(cuts)-1)
	rate, stride := int64(a.SampleRate), int64(2*channels)
	for i, end := range cuts[1:] {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		begin := cuts[i]
		offset, size := begin*stride, (end-begin)*stride
		// 临时 PCM 起始预留 44 字节。按时间顺序同步上传，复用已上传区间的末尾
		// 放置下一段 WAV 头。原资源始终只读，无需在内存中复制每个切片。
		if _, err := pcm.WriteAt(narrationWaveHeader(a.SampleRate, channels, size), offset); err != nil {
			return nil, err
		}
		file := io.NewSectionReader(pcm, offset, size+narrationWaveHeaderSize)
		duration := ((end-begin)*1000 + rate - 1) / rate
		identity := fmt.Sprintf("digital-human:pcm16:v1:%s:%d:%d:%d:%d", a.Fingerprint, rate, channels, begin, end)
		r, err := s.UploadGeneratedResourceFile(userID, fmt.Sprintf("配音片段-%03d.wav", i+1),
			file.Size(), "audio", 0, 0, duration, file, identity)
		if err != nil {
			return nil, err
		}
		if r == nil || r.ID == "" || r.UserID != userID || r.Status != model.ResourceStatusReady ||
			r.Kind != "audio" || r.DurationMs != duration {
			return nil, NewAppError(409, "配音片段尚未就绪，请重新准备")
		}
		ids = append(ids, r.ID)
	}
	return ids, nil
}
