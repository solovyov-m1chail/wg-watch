// Файл: /opt/wg-watch/src/manager/wg-watch-manager.go
// HTTP-агент управления клиентами wg-watch: принимает /api/create, /api/delete, /api/config и запускает bash-скрипты create-client.sh, delete-client.sh и download-client-config.sh с таймаутом, возвращая их JSON-вывод как есть.
// Запускается от root и блокируется через flock и pid-файл в PID_DIR.
// Слушает MANAGER_HOST:MANAGER_PORT (по умолчанию 127.0.0.1:18083).
// Все /api/* защищены общим секретом MANAGER_TOKEN (заголовок X-Manager-Token), сравнение constant-time; /healthz доступен без токена для мониторинга.
// Длина MANAGER_TOKEN проверяется на старте (TOKEN_MIN_LEN, по умолчанию 32).
// CLIENT_NAME_MAX (по умолчанию 64) задаёт допустимую длину имени клиента и должен совпадать с Flask; имя проверяется регуляркой.
// CLIENT_SCRIPT_TIMEOUT (по умолчанию 30 с) — таймаут скрипта; должен быть меньше MANAGER_TIMEOUT во Flask, иначе Flask оборвёт запрос раньше, чем скрипт завершится.
// create/delete сериализуются мьютексом (меняют конфиг WireGuard и выдают IP), скачивание конфига блокировку не берёт.
// Контекст выполнения скрипта не зависит от запроса: если Flask оборвёт соединение, скрипт всё равно дойдёт до конца.
// Ответ скрипта возвращается как есть с корректным статусом: exit==0 и ok:true → 200, exit==0 и ok:false → 400, прочие ошибки/невалидный JSON/нет ok — 500.
// Свой лог (MANAGER_LOG) менеджер ротирует сам в .gz (LOG_MAX_BYTES, LOG_BACKUP_COUNT, LOG_MAX_AGE_DAYS).
// Коды выхода: 0 — норма, 1 — ошибка, 78 (EX_CONFIG) — ошибка конфигурации; systemd с RestartPreventExitStatus=78 не рестартит сервис в цикле.
package main

import (
	"compress/gzip"
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

// ═══════════════════════════════════════════════════════════════════════
// 1. КОНСТАНТЫ
// ═══════════════════════════════════════════════════════════════════════

// ─── Коды выхода ──────────────────────────────────────────────────────
// EX_CONFIG: systemd с RestartPreventExitStatus=78 не рестартит.
const (
	exitOK     = 0
	exitErr    = 1
	exitConfig = 78

	maxBodyBytes  = 64 * 1024
	maxStderrLen  = 500
	maxNameLenLim = 255

	// Сколько ждать завершения активных запросов при остановке сервиса.
	shutdownTimeout = 10 * time.Second
)

// ═══════════════════════════════════════════════════════════════════════
// 2. ГЛОБАЛЬНЫЕ ПЕРЕМЕННЫЕ
// ═══════════════════════════════════════════════════════════════════════

// ─── logger ───────────────────────────────────────────────────────────
// Кастомный логгер с форматом: [YYYY-MM-DD HH:MM:SS] [LEVEL] сообщение
var logger *Logger

type Logger struct {
	mu  sync.Mutex
	out io.Writer
}

func NewLogger(out io.Writer) *Logger {
	return &Logger{out: out}
}

func (l *Logger) logf(level, format string, v ...interface{}) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now().Format("2006-01-02 15:04:05")
	msg := fmt.Sprintf(format, v...)
	fmt.Fprintf(l.out, "[%s] [%s] %s\n", now, level, msg)
}

func (l *Logger) Infof(format string, v ...interface{}) {
	l.logf("INFO", format, v...)
}

func (l *Logger) Warnf(format string, v ...interface{}) {
	l.logf("WARN", format, v...)
}

func (l *Logger) Errorf(format string, v ...interface{}) {
	l.logf("ERROR", format, v...)
}

func (l *Logger) Fatalf(format string, v ...interface{}) {
	l.logf("FATAL", format, v...)
}

// ─── managerToken ─────────────────────────────────────────────────────
// Общий секрет с Flask, заполняется в loadEnvFile+main().
var managerToken string

// ─── scriptTimeout ────────────────────────────────────────────────────
// Таймаут bash-скрипта, заполняется в main() из env.
var scriptTimeout time.Duration

// ─── scriptMu ─────────────────────────────────────────────────────────
// Сериализует create/delete: они меняют конфиг WireGuard и выдают IP-адреса.
var scriptMu sync.Mutex

// ─── validName ────────────────────────────────────────────────────────
// Регулярка для имени клиента, строится в main() из CLIENT_NAME_MAX.
var validName *regexp.Regexp

// ─── validIP ──────────────────────────────────────────────────────────
// Допустимый формат IP/CIDR в --ip.
var validIP = regexp.MustCompile(`^[0-9a-fA-F:.]+(/[0-9]{1,3})?$`)

// ─── pidFile / lockFile ───────────────────────────────────────────────
// PID-файл и flock для защиты от двойного запуска менеджера.
var (
	pidFile  string
	lockFile *os.File
)

// ─── ClientRequest ────────────────────────────────────────────────────
type ClientRequest struct {
	Name string `json:"name"`
	IP   string `json:"ip,omitempty"`
}

// ═══════════════════════════════════════════════════════════════════════
// 3. УТИЛИТЫ
// ═══════════════════════════════════════════════════════════════════════

// ─── fatalExit ────────────────────────────────────────────────────────
// Логирует причину и выходит с кодом EX_CONFIG: systemd с RestartPreventExitStatus=78 не будет перезапускать сервис в цикле.
func fatalExit(msg string) {
	logger.Fatalf("%s", msg)
	os.Exit(exitConfig)
}

// ─── truncateUTF8 ─────────────────────────────────────────────────────
// Обрезает строку до max байт по границе руны.
func truncateUTF8(s string, max int) string {
	if len(s) <= max {
		return s
	}
	cut := max
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

// ─── writeJSONError ───────────────────────────────────────────────────
// Отдаёт JSON-ошибку с корректным Content-Type.
func writeJSONError(w http.ResponseWriter, code int, errMsg string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"ok":    false,
		"error": errMsg,
	})
}

// ─── acquireLock ──────────────────────────────────────────────────────
// Создаёт flock и PID-файл. Защита от двойного запуска менеджера.
func acquireLock() error {
	pidDir := os.Getenv("PID_DIR")
	if pidDir == "" {
		pidDir = "/opt/wg-watch/pids"
	}
	if err := os.MkdirAll(pidDir, 0750); err != nil {
		return fmt.Errorf("cannot create pid dir: %w", err)
	}

	pidFile = filepath.Join(pidDir, "manager.pid")
	lockPath := filepath.Join(pidDir, "manager.lock")

	lf, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0640)
	if err != nil {
		return fmt.Errorf("cannot open lock file: %w", err)
	}
	if err := syscall.Flock(int(lf.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lf.Close()
		return fmt.Errorf("manager is already running (flock held)")
	}
	lockFile = lf

	// Проверяем stale PID
	if data, err := os.ReadFile(pidFile); err == nil {
		owner, _ := strconv.Atoi(strings.TrimSpace(string(data)))
		if owner > 0 && owner != os.Getpid() {
			// Проверяем, жив ли процесс
			if _, err := os.Stat(fmt.Sprintf("/proc/%d", owner)); err == nil {
				lf.Close()
				return fmt.Errorf("manager already running with pid %d", owner)
			}
			logger.Infof("removing stale pid file (pid %d not found)", owner)
			os.Remove(pidFile)
		}
	}

	if err := os.WriteFile(pidFile, []byte(fmt.Sprintf("%d", os.Getpid())), 0640); err != nil {
		lf.Close()
		return fmt.Errorf("cannot write pid file: %w", err)
	}
	return nil
}

// ─── cleanup ──────────────────────────────────────────────────────────
// Удаляет PID-файл и освобождает flock.
func cleanup() {
	if pidFile != "" {
		os.Remove(pidFile)
	}
	if lockFile != nil {
		syscall.Flock(int(lockFile.Fd()), syscall.LOCK_UN)
		lockFile.Close()
	}
}

// ═══════════════════════════════════════════════════════════════════════
// РОТАЦИЯ ЛОГОВ
// ═══════════════════════════════════════════════════════════════════════
// Когда файл перерастает LOG_MAX_BYTES, он сжимается в <файл>.1.gz, старые архивы сдвигаются (.2.gz, .3.gz …).
// Хранится не больше LOG_BACKUP_COUNT архивов и не дольше LOG_MAX_AGE_DAYS дней. Сторонний logrotate не нужен.
// Этот блок намеренно одинаков в демоне и менеджере: это два независимых Go-модуля.

const (
	defLogMaxBytes    = 5000000
	defLogBackupCount = 5
	defLogMaxAgeDays  = 30

	// Пауза перед повторной попыткой после неудачной ротации (например, кончилось место на диске).
	logRotateRetry = time.Minute
)

type rotatingLog struct {
	mu         sync.Mutex
	path       string
	maxBytes   int64 // 0 — ротация выключена
	keep       int
	maxAge     time.Duration // 0 — по возрасту не удалять
	f          *os.File
	retryAfter time.Time
}

func newRotatingLog(path string, maxBytes, keep, maxAgeDays int) *rotatingLog {
	return &rotatingLog{
		path:     path,
		maxBytes: int64(maxBytes),
		keep:     keep,
		maxAge:   time.Duration(maxAgeDays) * 24 * time.Hour,
	}
}

// openLocked открывает файл на дозапись. O_NOFOLLOW: сервис работает от root, поэтому по симлинкам не ходим.
func (l *rotatingLog) openLocked() error {
	if l.f != nil {
		return nil
	}
	f, err := os.OpenFile(l.path, os.O_APPEND|os.O_CREATE|os.O_WRONLY|syscall.O_NOFOLLOW, 0640)
	if err != nil {
		return err
	}
	if st, err := f.Stat(); err == nil && st.Mode().IsRegular() {
		f.Chmod(0640)
	}
	l.f = f
	return nil
}

func (l *rotatingLog) closeLocked() {
	if l.f != nil {
		l.f.Close()
		l.f = nil
	}
}

// Open проверяет, что файл доступен на запись.
func (l *rotatingLog) Open() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.openLocked()
}

func (l *rotatingLog) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.closeLocked()
	return nil
}

func (l *rotatingLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()

	// Файл удалили или подменили снаружи — открываем заново, чтобы не писать «в пустоту».
	if l.f != nil {
		disk, errDisk := os.Lstat(l.path)
		cur, errCur := l.f.Stat()
		if errDisk != nil || errCur != nil || !os.SameFile(disk, cur) {
			l.closeLocked()
		}
	}
	if err := l.openLocked(); err != nil {
		return 0, err
	}

	if l.maxBytes > 0 && time.Now().After(l.retryAfter) {
		st, err := l.f.Stat()
		if err == nil && st.Mode().IsRegular() && st.Size() > 0 && st.Size()+int64(len(p)) > l.maxBytes {
			if err := l.rotateLocked(); err != nil {
				// Строку всё равно допишем в текущий файл; сообщение уходит в journald.
				fmt.Fprintf(os.Stderr, "WARN: log rotation failed for %s: %v\n", l.path, err)
				l.retryAfter = time.Now().Add(logRotateRetry)
			}
			if err := l.openLocked(); err != nil {
				return 0, err
			}
		}
	}
	return l.f.Write(p)
}

func (l *rotatingLog) archive(n int) string {
	return fmt.Sprintf("%s.%d.gz", l.path, n)
}

// rotateLocked сначала полностью сжимает файл и только потом сдвигает архивы и удаляет оригинал:
// при любой ошибке текущий лог и старые архивы остаются на месте.
func (l *rotatingLog) rotateLocked() error {
	tmp := l.path + ".gz.tmp"
	os.Remove(tmp)
	if err := gzipFile(l.path, tmp); err != nil {
		os.Remove(tmp)
		return err
	}
	os.Remove(l.archive(l.keep))
	for i := l.keep - 1; i >= 1; i-- {
		if err := os.Rename(l.archive(i), l.archive(i+1)); err != nil && !os.IsNotExist(err) {
			os.Remove(tmp)
			return err
		}
	}
	if err := os.Rename(tmp, l.archive(1)); err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Remove(l.path); err != nil {
		return err
	}
	l.closeLocked()
	l.pruneLocked()
	return nil
}

// gzipFile сжимает src в новый файл dst. Время изменения сохраняется: по нему считается возраст архива.
func gzipFile(src, dst string) error {
	in, err := os.OpenFile(src, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer in.Close()
	st, err := in.Stat()
	if err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0640)
	if err != nil {
		return err
	}
	defer out.Close()
	zw := gzip.NewWriter(out)
	zw.Name = filepath.Base(src)
	zw.ModTime = st.ModTime()
	if _, err := io.Copy(zw, in); err != nil {
		return err
	}
	if err := zw.Close(); err != nil {
		return err
	}
	if err := out.Sync(); err != nil {
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	return os.Chtimes(dst, st.ModTime(), st.ModTime())
}

// pruneLocked удаляет лишние (номер больше keep) и слишком старые архивы.
func (l *rotatingLog) pruneLocked() {
	matches, _ := filepath.Glob(l.path + ".*.gz")
	for _, m := range matches {
		n, err := strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(m, l.path+"."), ".gz"))
		if err != nil {
			continue // чужой файл, не трогаем
		}
		st, err := os.Lstat(m)
		if err != nil {
			continue
		}
		if n > l.keep || (l.maxAge > 0 && time.Since(st.ModTime()) > l.maxAge) {
			os.Remove(m)
		}
	}
}

// startJanitor чистит архивы при старте и далее раз в час, даже если в лог никто не пишет.
func (l *rotatingLog) startJanitor() {
	prune := func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		l.pruneLocked()
	}
	prune()
	go func() {
		for range time.Tick(time.Hour) {
			prune()
		}
	}()
}

// fileOrStderr пишет в файл лога, а в stderr (journald) — только если записать в файл не удалось.
type fileOrStderr struct{ file io.Writer }

func (w fileOrStderr) Write(p []byte) (int, error) {
	if _, err := w.file.Write(p); err != nil {
		return os.Stderr.Write(p)
	}
	return len(p), nil
}

// envInt читает необязательную числовую переменную: не задана — def; задана — должна быть >= min.
func envInt(name string, def, min int) int {
	v := os.Getenv(name)
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < min {
		fmt.Fprintf(os.Stderr, "err: %s (min %d)\n", name, min)
		os.Exit(exitConfig)
	}
	return n
}

// ═══════════════════════════════════════════════════════════════════════
// 4. ЗАГРУЗКА ENV
// ═══════════════════════════════════════════════════════════════════════

// ─── loadEnvFile ──────────────────────────────────────────────────────
// Читает простой .env файл (KEY=VALUE) и устанавливает переменные.
// Уже заданные в окружении переменные (включая пустые) не перезаписываются; снимает внешние одинарные/двойные кавычки у значений.
func loadEnvFile(path string) {
	data, err := os.ReadFile(path)
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.SplitN(line, "=", 2)
		if len(parts) != 2 {
			continue
		}
		key := strings.TrimSpace(parts[0])
		if key == "" {
			continue
		}
		val := strings.TrimSpace(parts[1])
		if n := len(val); n >= 2 {
			first, last := val[0], val[n-1]
			if (first == '"' && last == '"') || (first == '\'' && last == '\'') {
				val = val[1 : n-1]
			}
		}
		if _, exists := os.LookupEnv(key); !exists {
			os.Setenv(key, val)
		}
	}
}

// ═══════════════════════════════════════════════════════════════════════
// 5. ПРОВЕРКА ТОКЕНА
// ═══════════════════════════════════════════════════════════════════════

// ─── requireToken ─────────────────────────────────────────────────────
// Проверяет заголовок X-Manager-Token за постоянное время; сравнение constant-time защищает от timing-атак на секрет.
func requireToken(next http.HandlerFunc) http.HandlerFunc {
	want := []byte(managerToken)
	return func(w http.ResponseWriter, r *http.Request) {
		got := []byte(r.Header.Get("X-Manager-Token"))
		// Ранний выход по длине: сама длина токена — не секрет, а ConstantTimeCompare требует одинаковых длин.
		if len(got) != len(want) || subtle.ConstantTimeCompare(got, want) != 1 {
			logger.Warnf("AUTH: rejected %s from %s", r.URL.Path, r.RemoteAddr)
			writeJSONError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next(w, r)
	}
}

// ═══════════════════════════════════════════════════════════════════════
// 6. ОБРАБОТЧИКИ
// ═══════════════════════════════════════════════════════════════════════

// ─── handleCreate ─────────────────────────────────────────────────────
func handleCreate(w http.ResponseWriter, r *http.Request) {
	handleScript(w, r, "create-client.sh", http.MethodPost)
}

// ─── handleDelete ─────────────────────────────────────────────────────
func handleDelete(w http.ResponseWriter, r *http.Request) {
	handleScript(w, r, "delete-client.sh", http.MethodPost)
}

// ─── handleConfig ─────────────────────────────────────────────────────
func handleConfig(w http.ResponseWriter, r *http.Request) {
	handleScript(w, r, "download-client-config.sh", http.MethodGet)
}

// ─── handleScript ─────────────────────────────────────────────────────
// Общая обвязка вызова bash-скрипта; allowedMethod — единственный разрешённый HTTP-метод для этого эндпоинта.
func handleScript(w http.ResponseWriter, r *http.Request, scriptName, allowedMethod string) {
	if r.Method != allowedMethod {
		w.Header().Set("Allow", allowedMethod)
		writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed")
		return
	}

	// Ограничиваем тело запроса.
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)

	var req ClientRequest
	if r.Method == http.MethodPost {
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			logger.Errorf("invalid json from %s: %v", r.RemoteAddr, err)
			writeJSONError(w, http.StatusBadRequest, "invalid_json")
			return
		}
	} else {
		req.Name = r.URL.Query().Get("name")
		req.IP = r.URL.Query().Get("ip")
	}

	name := strings.TrimSpace(req.Name)
	ip := strings.TrimSpace(req.IP)

	if !validName.MatchString(name) || strings.HasPrefix(name, ".") {
		logger.Errorf("invalid client name %q from %s", name, r.RemoteAddr)
		writeJSONError(w, http.StatusBadRequest, "invalid_name")
		return
	}
	if ip != "" && !validIP.MatchString(ip) {
		logger.Errorf("invalid client ip %q from %s", ip, r.RemoteAddr)
		writeJSONError(w, http.StatusBadRequest, "invalid_ip")
		return
	}

	if ip != "" {
		logger.Infof("ACTION: running %s for client %q (ip=%s)", scriptName, name, ip)
	} else {
		logger.Infof("ACTION: running %s for client %q", scriptName, name)
	}

	// create/delete выполняем по одному; скачивание конфига только читает, ему блокировка не нужна.
	if scriptName != "download-client-config.sh" {
		scriptMu.Lock()
		defer scriptMu.Unlock()
	}
	// Контекст не зависит от запроса: если Flask оборвёт соединение, скрипт всё равно дойдёт до конца (иначе клиент останется наполовину создан).
	ctx, cancel := context.WithTimeout(context.Background(), scriptTimeout)
	defer cancel()

	scriptDir := os.Getenv("CLIENT_SCRIPTS_DIR")
	if scriptDir == "" {
		scriptDir = "/opt/wg-watch/scripts"
	}
	scriptPath := filepath.Join(scriptDir, scriptName)

	args := []string{"--name", name, "--json"}
	if ip != "" {
		args = append(args, "--ip", ip)
	}

	cmd := exec.CommandContext(ctx, scriptPath, args...)
	cmd.Env = os.Environ()

	// Output() не даёт логам скрипта (INFO: email sent...) смешаться с JSON в stdout.
	out, err := cmd.Output()

	// Определяет HTTP-статус ответа: exit==0 и ok:true → 200; exit==0 и ok:false → 400 (скрипт отработал, но операция не удалась); exit!=0 → 500, кроме случая, когда скрипт всё же отдал JSON с ok:false — тогда тоже 400; нет stdout → 500.
	if err != nil {
		if ctx.Err() == context.DeadlineExceeded {
			logger.Errorf("script %s timed out for %q (limit=%s)",
				scriptName, name, scriptTimeout)
		} else if exitErr, ok := err.(*exec.ExitError); ok {
			stderr := truncateUTF8(string(exitErr.Stderr), maxStderrLen)
			logger.Errorf("script %s failed for %q: %v, stderr: %s",
				scriptName, name, err, stderr)
		} else {
			logger.Errorf("script %s failed for %q: %v", scriptName, name, err)
		}
		if len(out) == 0 {
			writeJSONError(w, http.StatusInternalServerError, "internal_error")
			return
		}
	} else {
		logger.Infof("SUCCESS: %s completed for client %q", scriptName, name)
	}

	// Пытается интерпретировать stdout как JSON и вернуть 400 вместо 200, если там ok:false, чтобы клиент (Flask) корректно понял «неуспех».
	statusCode := http.StatusOK
	var parsed map[string]interface{}
	if jerr := json.Unmarshal(out, &parsed); jerr != nil || parsed == nil {
		// Невалидный JSON — это не штатный ответ скрипта.
		logger.Errorf("script %s returned non-JSON stdout for %q (len=%d)",
			scriptName, name, len(out))
		writeJSONError(w, http.StatusInternalServerError, "invalid_script_output")
		return
	}
	if v, exists := parsed["ok"]; exists {
		if b, isBool := v.(bool); isBool && !b {
			statusCode = http.StatusBadRequest
		}
	} else {
		// Контракт: скрипт обязан вернуть поле ok.
		logger.Errorf("script %s output has no 'ok' field for %q", scriptName, name)
		writeJSONError(w, http.StatusInternalServerError, "invalid_script_output")
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(statusCode)
	w.Write(out)
}

// ═══════════════════════════════════════════════════════════════════════
// 7. MAIN
// ═══════════════════════════════════════════════════════════════════════

// ─── main ─────────────────────────────────────────────────────────────
func main() {
	loadEnvFile("/opt/wg-watch/conf/wg-watch-manager.env")

	logPath := os.Getenv("MANAGER_LOG")
	if logPath == "" {
		logPath = "/opt/wg-watch/logs/wg-watch-manager.log"
	}

	host := os.Getenv("MANAGER_HOST")
	if host == "" {
		host = "127.0.0.1"
	}
	port := os.Getenv("MANAGER_PORT")
	if port == "" {
		port = "18083"
	}
	if p, err := strconv.Atoi(port); err != nil || p < 1 || p > 65535 {
		fmt.Fprintln(os.Stderr, "err: MANAGER_PORT")
		os.Exit(exitConfig)
	}

	if err := os.MkdirAll(filepath.Dir(logPath), 0750); err != nil {
		fmt.Fprintf(os.Stderr, "cannot create log dir: %v\n", err)
		os.Exit(exitConfig)
	}
	logMaxBytes := envInt("LOG_MAX_BYTES", defLogMaxBytes, 0)
	if logMaxBytes > 0 && logMaxBytes < 1024 {
		fmt.Fprintln(os.Stderr, "err: LOG_MAX_BYTES (0 or >= 1024)")
		os.Exit(exitConfig)
	}
	f := newRotatingLog(logPath, logMaxBytes,
		envInt("LOG_BACKUP_COUNT", defLogBackupCount, 1),
		envInt("LOG_MAX_AGE_DAYS", defLogMaxAgeDays, 0))
	if err := f.Open(); err != nil {
		fmt.Fprintf(os.Stderr, "cannot open log file: %v\n", err)
		os.Exit(exitConfig)
	}
	defer f.Close()
	f.startJanitor()

	// Формат: [YYYY-MM-DD HH:MM:SS] [LEVEL] сообщение.
	// Пишем только в файл, чтобы не дублировать лог в journald.
	logger = NewLogger(fileOrStderr{f})

	managerToken = os.Getenv("MANAGER_TOKEN")
	if managerToken == "" {
		fatalExit("MANAGER_TOKEN is required (env or wg-watch-manager.env)")
	}

	// Слишком короткий секрет легко подобрать, поэтому в работу не пускаем; порог через TOKEN_MIN_LEN (по умолчанию 32), ниже 16 не имеет смысла.
	tokenMinLen := 32
	if v := os.Getenv("TOKEN_MIN_LEN"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 16 {
			tokenMinLen = n
		}
	}
	if len(managerToken) < tokenMinLen {
		fatalExit(fmt.Sprintf("MANAGER_TOKEN is too short (min %d chars)", tokenMinLen))
	}

	// CLIENT_NAME_MAX должен совпадать с Flask.
	nameMaxRaw := os.Getenv("CLIENT_NAME_MAX")
	if nameMaxRaw == "" {
		nameMaxRaw = "64"
	}
	nameMax, err := strconv.Atoi(nameMaxRaw)
	if err != nil || nameMax < 1 || nameMax > maxNameLenLim {
		fatalExit(fmt.Sprintf("CLIENT_NAME_MAX invalid: %q", nameMaxRaw))
	}
	validName = regexp.MustCompile(fmt.Sprintf(`^[A-Za-z0-9._-]{1,%d}$`, nameMax))

	// CLIENT_SCRIPT_TIMEOUT должен быть меньше MANAGER_TIMEOUT во Flask (35с), иначе Flask оборвёт запрос раньше, чем скрипт завершится.
	timeoutRaw := os.Getenv("CLIENT_SCRIPT_TIMEOUT")
	if timeoutRaw == "" {
		timeoutRaw = "30"
	}
	parsed, err := time.ParseDuration(timeoutRaw + "s")
	if err != nil || parsed <= 0 {
		fatalExit(fmt.Sprintf("CLIENT_SCRIPT_TIMEOUT invalid: %q", timeoutRaw))
	}
	scriptTimeout = parsed

	mux := http.NewServeMux()
	mux.HandleFunc("/api/create", requireToken(handleCreate))
	mux.HandleFunc("/api/delete", requireToken(handleDelete))
	mux.HandleFunc("/api/config", requireToken(handleConfig))
	// /api/ping — заглушка для проверки токена со стороны Flask.
	mux.HandleFunc("/api/ping", requireToken(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.Write([]byte(`{"ok":true,"message":"pong"}`))
	}))
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.Write([]byte(`{"status":"ok"}`))
	})

	addr := fmt.Sprintf("%s:%s", host, port)
	srv := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      scriptTimeout + 15*time.Second,
		IdleTimeout:       60 * time.Second,
	}

	// Порт занимаем заранее, чтобы "started service" не писалось, если адрес занят.
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		logger.Fatalf("cannot listen on %s: %v", addr, err)
		os.Exit(exitErr)
	}

	// Корректная остановка по SIGTERM/SIGINT: даём завершиться запросам (в том числе скриптам create/delete), но не дольше shutdownTimeout.
	stopCh := make(chan os.Signal, 1)
	signal.Notify(stopCh, syscall.SIGTERM, syscall.SIGINT)
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		<-stopCh
		logger.Infof("stopped service")
		ctx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
		defer cancel()
		if err := srv.Shutdown(ctx); err != nil {
			logger.Warnf("shutdown: %v", err)
		}
	}()

	// PID-файл и защита от двойного запуска
	if err := acquireLock(); err != nil {
		fatalExit(err.Error())
	}
	defer cleanup()

	logger.Infof("started service")
	logger.Infof("Manager API listening on %s", addr)
	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		logger.Fatalf("server failed: %v", err)
		os.Exit(exitErr)
	}
	// Serve возвращается сразу после Shutdown; ждём, пока он действительно завершится.
	<-stopped
}
