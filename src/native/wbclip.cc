// wbclip: Windows clipboard helpers for SSH Workbench (CF_HDROP file lists, virtual files for Explorer).
//
// Node-API module with no build-time dependency on Node/Electron headers or node.lib:
// the few napi_* functions we need are resolved at load time from the host process
// (node.exe or electron.exe both export them), so the same binary works in both.
// Build: scripts/build-native.mjs (MSVC).

#define UNICODE
#define _UNICODE
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <shlobj.h>
#include <shellapi.h>
#include <wincrypt.h>
#include <ole2.h>
#include <objidl.h>
#include <algorithm>
#include <atomic>
#include <map>
#include <mutex>
#include <cstdio>
#include <string>
#include <vector>

// ---------------------------------------------------------------- minimal Node-API
extern "C" {
typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_callback_info__* napi_callback_info;
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);
typedef int napi_status;  // 0 == napi_ok
typedef struct napi_threadsafe_function__* napi_threadsafe_function;
typedef void (*napi_finalize)(napi_env env, void* data, void* hint);
typedef void (*napi_threadsafe_function_call_js)(napi_env env, napi_value js_callback, void* context, void* data);
}

#define NAPI_FUNCS(X)                                                                                   \
  X(napi_create_function, napi_env, const char*, size_t, napi_callback, void*, napi_value*)            \
  X(napi_set_named_property, napi_env, napi_value, const char*, napi_value)                            \
  X(napi_get_cb_info, napi_env, napi_callback_info, size_t*, napi_value*, napi_value*, void**)          \
  X(napi_get_array_length, napi_env, napi_value, uint32_t*)                                             \
  X(napi_is_array, napi_env, napi_value, bool*)                                                         \
  X(napi_get_element, napi_env, napi_value, uint32_t, napi_value*)                                      \
  X(napi_get_value_string_utf16, napi_env, napi_value, char16_t*, size_t, size_t*)                      \
  X(napi_create_string_utf16, napi_env, const char16_t*, size_t, napi_value*)                           \
  X(napi_create_array_with_length, napi_env, size_t, napi_value*)                                       \
  X(napi_set_element, napi_env, napi_value, uint32_t, napi_value)                                       \
  X(napi_create_object, napi_env, napi_value*)                                                          \
  X(napi_get_boolean, napi_env, bool, napi_value*)                                                      \
  X(napi_get_value_bool, napi_env, napi_value, bool*)                                                   \
  X(napi_create_uint32, napi_env, uint32_t, napi_value*)                                                \
  X(napi_get_null, napi_env, napi_value*)                                                               \
  X(napi_throw_error, napi_env, const char*, const char*)                                              \
  X(napi_get_buffer_info, napi_env, napi_value, void**, size_t*)                                        \
  X(napi_create_buffer_copy, napi_env, size_t, const void*, void**, napi_value*)                       \
  X(napi_get_named_property, napi_env, napi_value, const char*, napi_value*)                           \
  X(napi_get_value_double, napi_env, napi_value, double*)                                              \
  X(napi_get_value_uint32, napi_env, napi_value, uint32_t*)                                            \
  X(napi_create_double, napi_env, double, napi_value*)                                                 \
  X(napi_get_undefined, napi_env, napi_value*)                                                         \
  X(napi_call_function, napi_env, napi_value, napi_value, size_t, const napi_value*, napi_value*)      \
  X(napi_create_string_utf8, napi_env, const char*, size_t, napi_value*)                               \
  X(napi_create_threadsafe_function, napi_env, napi_value, napi_value, napi_value, size_t, size_t, void*, napi_finalize, void*, napi_threadsafe_function_call_js, napi_threadsafe_function*) \
  X(napi_call_threadsafe_function, napi_threadsafe_function, void*, int)                               \
  X(napi_unref_threadsafe_function, napi_env, napi_threadsafe_function)

#define DECLARE_PTR(name, ...) static napi_status (*p_##name)(__VA_ARGS__) = nullptr;
NAPI_FUNCS(DECLARE_PTR)

static bool ResolveNapi() {
  HMODULE host = GetModuleHandleW(nullptr);
  bool ok = true;
#define RESOLVE(name, ...)                                                                \
  p_##name = reinterpret_cast<decltype(p_##name)>(GetProcAddress(host, #name));          \
  if (!p_##name) ok = false;
  NAPI_FUNCS(RESOLVE)
  return ok;
}

// ---------------------------------------------------------------- helpers
static const UINT CF_PREFERRED_DROPEFFECT = RegisterClipboardFormatW(CFSTR_PREFERREDDROPEFFECT);
static const UINT CF_WB_MARKER = RegisterClipboardFormatW(L"SSHWorkbench.ClipboardId");

static napi_value Str(napi_env env, const std::wstring& s) {
  napi_value v;
  p_napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(s.c_str()), s.size(), &v);
  return v;
}

static napi_value Null(napi_env env) {
  napi_value v;
  p_napi_get_null(env, &v);
  return v;
}

static napi_value Bool(napi_env env, bool b) {
  napi_value v;
  p_napi_get_boolean(env, b, &v);
  return v;
}

static bool GetWString(napi_env env, napi_value v, std::wstring* out) {
  size_t len = 0;
  if (p_napi_get_value_string_utf16(env, v, nullptr, 0, &len) != 0) return false;
  std::u16string buf(len + 1, u'\0');
  if (p_napi_get_value_string_utf16(env, v, buf.data(), buf.size(), &len) != 0) return false;
  out->assign(reinterpret_cast<const wchar_t*>(buf.data()), len);
  return true;
}

static napi_value Throw(napi_env env, const char* msg) {
  p_napi_throw_error(env, nullptr, msg);
  return nullptr;
}

class ClipboardLock;
static napi_value ThrowOpen(napi_env env, const ClipboardLock& lock);

// The clipboard may be briefly held by another process: retry for ~500 ms.
class ClipboardLock {
 public:
  ClipboardLock() {
    for (int i = 0; i < 50 && !open_; i++) {
      open_ = OpenClipboard(nullptr) != FALSE;
      if (!open_) {
        err_ = GetLastError();
        Sleep(10);
      }
    }
  }
  ~ClipboardLock() {
    if (open_) CloseClipboard();
  }
  bool ok() const { return open_; }
  DWORD error() const { return err_; }

 private:
  bool open_ = false;
  DWORD err_ = 0;
};

static napi_value ThrowOpen(napi_env env, const ClipboardLock& lock) {
  char msg[96];
  wsprintfA(msg, "Cannot open the clipboard (Windows error %lu)", lock.error());
  return Throw(env, msg);
}

static HGLOBAL AllocCopy(const void* data, size_t size) {
  HGLOBAL h = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, size);
  if (!h) return nullptr;
  void* p = GlobalLock(h);
  memcpy(p, data, size);
  GlobalUnlock(h);
  return h;
}

// ---------------------------------------------------------------- virtual files (remote -> Explorer)
//
// Remote files are offered to Explorer as "virtual files" (CFSTR_FILEDESCRIPTORW + CFSTR_FILECONTENTS),
// so Ctrl+V in Explorer works at once and Explorer shows its own copy progress while the data
// arrives. The IDataObject lives on a dedicated STA thread (OLE clipboard owner). When Explorer reads
// a stream, the request goes to JavaScript through a thread-safe function; JS reads the bytes over
// SFTP and answers with respond(). While waiting, the STA thread keeps dispatching messages and COM
// calls, so clipboard reads from other threads (WM_RENDERFORMAT) never deadlock.

static UINT CF_FILEDESC = 0;
static UINT CF_FILECONTENTS = 0;
static const UINT WM_WB_OFFER = WM_APP + 1;
static const UINT WM_WB_SELFTEST = WM_APP + 2;
static const UINT WM_WB_DRAG = WM_APP + 3;

struct VItem {
  std::wstring name;  // relative path with backslashes
  uint64_t size = 0;
  int64_t mtimeMs = 0;
  bool dir = false;
};

struct Offer {
  uint32_t id = 0;
  std::wstring marker;
  std::wstring text;
  std::vector<VItem> items;
  bool drag = false;    // offered by drag & drop instead of the clipboard
  bool lazy = false;    // items are asked to JS the first time a drop target needs them
  bool listed = false;  // lazy list already obtained (or failed: `items` stays empty)
};

struct Request {
  uint32_t reqId = 0;
  uint32_t offer = 0;
  uint32_t index = 0;
  uint64_t offset = 0;
  uint32_t length = 0;
  bool close = false;     // stream released: JS may drop its reader
  bool selftest = false;  // carries a self-test report in `report`
  bool list = false;      // asks JS for the item list of a lazy (drag) offer: answered with respondList()
  bool dragEnd = false;   // a drag finished: `effect` is the drop effect (0 = cancelled), `hr` the result
  DWORD effect = 0;
  HRESULT hr = S_OK;
  std::vector<VItem> items;
  std::wstring report;
  HANDLE done = nullptr;
  std::vector<char> data;
  bool failed = false;
};

static std::mutex g_mu;
static std::map<uint32_t, Request*> g_pending;
static std::atomic<uint32_t> g_nextReq{1};
static napi_threadsafe_function g_tsfn = nullptr;
static HWND g_staWnd = nullptr;
static DWORD g_staThread = 0;
// The UI thread is inside DoDragDrop: JavaScript can't answer reads until the drag is over.
static std::atomic<bool> g_uiDragActive{false};
static std::atomic<long> g_lastHr{0};
static std::atomic<uint32_t> g_currentOffer{0};
static std::wstring g_currentMarker;  // guarded by g_mu
static IDataObject* g_currentObj = nullptr;  // STA thread only

static void Post(Request* r) {
  if (!g_tsfn || p_napi_call_threadsafe_function(g_tsfn, r, 0 /* nonblocking */) != 0) {
    if (r->done) {
      r->failed = true;
      SetEvent(r->done);
    } else
      delete r;
  }
}

/** Posts a request to JS and waits for respond()/respondList() while serving messages and COM calls. */
static bool PostAndWait(Request* r, int seconds) {
  r->reqId = g_nextReq++;
  r->done = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  {
    std::lock_guard<std::mutex> l(g_mu);
    g_pending[r->reqId] = r;
  }
  Post(r);
  DWORD which = 0;
  HRESULT hr = S_OK;
  for (int i = 0; i < seconds; i++) {
    hr = CoWaitForMultipleHandles(COWAIT_DISPATCH_CALLS | COWAIT_DISPATCH_WINDOW_MESSAGES, 1000, 1, &r->done, &which);
    if (hr != RPC_S_CALLPENDING) break;
  }
  {
    std::lock_guard<std::mutex> l(g_mu);
    g_pending.erase(r->reqId);
  }
  CloseHandle(r->done);
  return hr == S_OK && !r->failed;
}

// ---- IStream over one remote file
class VStream : public IStream {
 public:
  VStream(uint32_t offer, uint32_t index, uint64_t size, int64_t mtimeMs) : offer_(offer), index_(index), size_(size), mtime_(mtimeMs) {}

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (riid == IID_IUnknown || riid == IID_IStream || riid == IID_ISequentialStream) {
      *ppv = static_cast<IStream*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return InterlockedIncrement(&refs_); }
  ULONG STDMETHODCALLTYPE Release() override {
    LONG n = InterlockedDecrement(&refs_);
    if (n == 0) {
      Request* r = new Request();
      r->offer = offer_;
      r->index = index_;
      r->close = true;
      Post(r);
      delete this;
    }
    return n;
  }

  HRESULT STDMETHODCALLTYPE Read(void* pv, ULONG cb, ULONG* pcbRead) override {
    if (pcbRead) *pcbRead = 0;
    if (!pv) return STG_E_INVALIDPOINTER;
    if (pos_ >= size_ || cb == 0) return S_FALSE;
    if (g_uiDragActive) {
      // Explorer copies in the background right after the drop; JS is free again as soon as DoDragDrop
      // returns. A target that reads synchronously inside Drop would wait forever: give up after 5 s.
      static HANDLE never = CreateEventW(nullptr, TRUE, FALSE, nullptr);
      DWORD idx = 0;
      for (int i = 0; i < 100 && g_uiDragActive; i++)
        CoWaitForMultipleHandles(COWAIT_DISPATCH_CALLS | COWAIT_DISPATCH_WINDOW_MESSAGES, 50, 1, &never, &idx);
      if (g_uiDragActive) return STG_E_READFAULT;
    }
    ULONG want = static_cast<ULONG>(std::min<uint64_t>(std::min<ULONG>(cb, 4u << 20), size_ - pos_));
    Request* r = new Request();
    r->reqId = g_nextReq++;
    r->offer = offer_;
    r->index = index_;
    r->offset = pos_;
    r->length = want;
    r->done = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    {
      std::lock_guard<std::mutex> l(g_mu);
      g_pending[r->reqId] = r;
    }
    Post(r);
    DWORD which = 0;
    HRESULT hr = S_OK;
    // up to 5 minutes for one chunk (slow link); messages and COM calls keep being served meanwhile
    for (int i = 0; i < 300; i++) {
      hr = CoWaitForMultipleHandles(COWAIT_DISPATCH_CALLS | COWAIT_DISPATCH_WINDOW_MESSAGES, 1000, 1, &r->done, &which);
      if (hr != RPC_S_CALLPENDING) break;
    }
    {
      std::lock_guard<std::mutex> l(g_mu);
      g_pending.erase(r->reqId);
    }
    HRESULT result;
    if (hr != S_OK || r->failed) {
      result = STG_E_READFAULT;
    } else {
      ULONG n = static_cast<ULONG>(std::min<size_t>(r->data.size(), want));
      memcpy(pv, r->data.data(), n);
      pos_ += n;
      if (pcbRead) *pcbRead = n;
      result = n == 0 ? S_FALSE : S_OK;
    }
    CloseHandle(r->done);
    delete r;
    return result;
  }
  HRESULT STDMETHODCALLTYPE Write(const void*, ULONG, ULONG*) override { return STG_E_ACCESSDENIED; }
  HRESULT STDMETHODCALLTYPE Seek(LARGE_INTEGER move, DWORD origin, ULARGE_INTEGER* newPos) override {
    int64_t base = origin == STREAM_SEEK_SET ? 0 : origin == STREAM_SEEK_CUR ? static_cast<int64_t>(pos_) : static_cast<int64_t>(size_);
    int64_t p = base + move.QuadPart;
    if (p < 0) return STG_E_INVALIDFUNCTION;
    pos_ = static_cast<uint64_t>(p);
    if (newPos) newPos->QuadPart = pos_;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE SetSize(ULARGE_INTEGER) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE CopyTo(IStream* dst, ULARGE_INTEGER cb, ULARGE_INTEGER* read, ULARGE_INTEGER* written) override {
    std::vector<char> buf(1 << 20);
    uint64_t left = cb.QuadPart, total = 0;
    while (left > 0) {
      ULONG got = 0;
      HRESULT hr = Read(buf.data(), static_cast<ULONG>(std::min<uint64_t>(left, buf.size())), &got);
      if (FAILED(hr)) return hr;
      if (got == 0) break;
      ULONG put = 0;
      hr = dst->Write(buf.data(), got, &put);
      if (FAILED(hr)) return hr;
      total += got;
      left -= got;
    }
    if (read) read->QuadPart = total;
    if (written) written->QuadPart = total;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE Commit(DWORD) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE Revert() override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE LockRegion(ULARGE_INTEGER, ULARGE_INTEGER, DWORD) override { return STG_E_INVALIDFUNCTION; }
  HRESULT STDMETHODCALLTYPE UnlockRegion(ULARGE_INTEGER, ULARGE_INTEGER, DWORD) override { return STG_E_INVALIDFUNCTION; }
  HRESULT STDMETHODCALLTYPE Stat(STATSTG* st, DWORD) override {
    if (!st) return STG_E_INVALIDPOINTER;
    ZeroMemory(st, sizeof *st);
    st->type = STGTY_STREAM;
    st->cbSize.QuadPart = size_;
    st->grfMode = STGM_READ;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE Clone(IStream**) override { return E_NOTIMPL; }

 private:
  LONG refs_ = 1;
  uint32_t offer_, index_;
  uint64_t size_;
  int64_t mtime_;
  uint64_t pos_ = 0;
};

static FILETIME ToFileTime(int64_t ms) {
  ULARGE_INTEGER u;
  u.QuadPart = static_cast<uint64_t>(ms + 11644473600000LL) * 10000ULL;
  FILETIME ft{u.LowPart, u.HighPart};
  return ft;
}

/** The mouse is over one of our own windows (a drag inside the app, not towards Explorer). */
static bool CursorOverOwnWindow() {
  POINT p;
  if (!GetCursorPos(&p)) return false;
  HWND w = WindowFromPoint(p);
  DWORD pid = 0;
  if (w) GetWindowThreadProcessId(w, &pid);
  return pid == GetCurrentProcessId();
}

// ---- IDataObject offered on the OLE clipboard or by drag & drop.
// IDataObjectAsyncCapability lets Explorer copy a drop in the background, after DoDragDrop returns.
class VDataObject : public IDataObject, public IDataObjectAsyncCapability {
 public:
  explicit VDataObject(Offer* o) : offer_(o) {
    auto add = [&](UINT cf, DWORD tymed, LONG lindex) {
      FORMATETC f{static_cast<CLIPFORMAT>(cf), nullptr, DVASPECT_CONTENT, lindex, tymed};
      fmts_.push_back(f);
    };
    add(CF_FILEDESC, TYMED_HGLOBAL, -1);
    add(CF_FILECONTENTS, TYMED_ISTREAM, -1);
    add(CF_PREFERRED_DROPEFFECT, TYMED_HGLOBAL, -1);
    add(CF_WB_MARKER, TYMED_HGLOBAL, -1);
    add(CF_UNICODETEXT, TYMED_HGLOBAL, -1);
  }
  ~VDataObject() { delete offer_; }

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (riid == IID_IUnknown || riid == IID_IDataObject) {
      *ppv = static_cast<IDataObject*>(this);
      AddRef();
      return S_OK;
    }
    if (riid == IID_IDataObjectAsyncCapability && offer_->drag) {
      *ppv = static_cast<IDataObjectAsyncCapability*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return InterlockedIncrement(&refs_); }
  ULONG STDMETHODCALLTYPE Release() override {
    LONG n = InterlockedDecrement(&refs_);
    if (n == 0) delete this;
    return n;
  }

  // IDataObjectAsyncCapability
  HRESULT STDMETHODCALLTYPE SetAsyncMode(BOOL f) override {
    async_ = f;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetAsyncMode(BOOL* f) override {
    if (!f) return E_INVALIDARG;
    *f = async_;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE StartOperation(IBindCtx*) override {
    inOp_ = TRUE;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE InOperation(BOOL* f) override {
    if (!f) return E_INVALIDARG;
    *f = inOp_;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE EndOperation(HRESULT, IBindCtx*, DWORD) override {
    inOp_ = FALSE;
    return S_OK;
  }

  /** Virtual files are hidden from our own window: a drop inside the app is handled by the app itself. */
  bool HideFiles() const { return offer_->drag && CursorOverOwnWindow(); }

  /** Lazy (drag) offers ask JS for the list the first time it is needed. */
  bool EnsureItems() {
    if (!offer_->lazy || offer_->listed) return true;
    offer_->listed = true;
    Request* r = new Request();
    r->offer = offer_->id;
    r->list = true;
    bool ok = PostAndWait(r, 600);
    if (ok) offer_->items = std::move(r->items);
    delete r;
    return ok && !offer_->items.empty();
  }

  HRESULT STDMETHODCALLTYPE GetData(FORMATETC* f, STGMEDIUM* m) override {
    if (!f || !m) return E_INVALIDARG;
    ZeroMemory(m, sizeof *m);
    if ((f->cfFormat == CF_FILECONTENTS || f->cfFormat == CF_FILEDESC) && (HideFiles() || !EnsureItems())) return DV_E_FORMATETC;
    if (f->cfFormat == CF_FILECONTENTS) {
      if (!(f->tymed & TYMED_ISTREAM)) return DV_E_TYMED;
      if (f->lindex < 0 || static_cast<size_t>(f->lindex) >= offer_->items.size()) return DV_E_LINDEX;
      const VItem& it = offer_->items[f->lindex];
      if (it.dir) return DV_E_LINDEX;
      m->tymed = TYMED_ISTREAM;
      m->pstm = new VStream(offer_->id, static_cast<uint32_t>(f->lindex), it.size, it.mtimeMs);
      return S_OK;
    }
    if (!(f->tymed & TYMED_HGLOBAL)) return DV_E_TYMED;
    HGLOBAL h = nullptr;
    if (f->cfFormat == CF_FILEDESC) {
      size_t n = offer_->items.size();
      size_t bytes = sizeof(FILEGROUPDESCRIPTORW) + (n ? n - 1 : 0) * sizeof(FILEDESCRIPTORW);
      h = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes);
      if (!h) return E_OUTOFMEMORY;
      auto* g = static_cast<FILEGROUPDESCRIPTORW*>(GlobalLock(h));
      g->cItems = static_cast<UINT>(n);
      for (size_t i = 0; i < n; i++) {
        const VItem& it = offer_->items[i];
        FILEDESCRIPTORW& d = g->fgd[i];
        d.dwFlags = FD_ATTRIBUTES | FD_PROGRESSUI | FD_UNICODE | (it.dir ? 0 : FD_FILESIZE) | (it.mtimeMs > 0 ? FD_WRITESTIME : 0);
        d.dwFileAttributes = it.dir ? FILE_ATTRIBUTE_DIRECTORY : FILE_ATTRIBUTE_NORMAL;
        d.nFileSizeHigh = static_cast<DWORD>(it.size >> 32);
        d.nFileSizeLow = static_cast<DWORD>(it.size & 0xFFFFFFFF);
        if (it.mtimeMs > 0) d.ftLastWriteTime = ToFileTime(it.mtimeMs);
        wcsncpy_s(d.cFileName, MAX_PATH, it.name.c_str(), _TRUNCATE);
      }
      GlobalUnlock(h);
    } else if (f->cfFormat == CF_PREFERRED_DROPEFFECT) {
      DWORD effect = DROPEFFECT_COPY;
      h = AllocCopy(&effect, sizeof effect);
    } else if (f->cfFormat == CF_WB_MARKER) {
      h = AllocCopy(offer_->marker.c_str(), (offer_->marker.size() + 1) * sizeof(wchar_t));
    } else if (f->cfFormat == CF_UNICODETEXT) {
      h = AllocCopy(offer_->text.c_str(), (offer_->text.size() + 1) * sizeof(wchar_t));
    } else {
      return DV_E_FORMATETC;
    }
    if (!h) return E_OUTOFMEMORY;
    m->tymed = TYMED_HGLOBAL;
    m->hGlobal = h;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetDataHere(FORMATETC*, STGMEDIUM*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE QueryGetData(FORMATETC* f) override {
    if (!f) return E_INVALIDARG;
    if ((f->cfFormat == CF_FILECONTENTS || f->cfFormat == CF_FILEDESC) && HideFiles()) return DV_E_FORMATETC;
    for (const FORMATETC& x : fmts_)
      if (x.cfFormat == f->cfFormat) return (x.tymed & f->tymed) ? S_OK : DV_E_TYMED;
    return DV_E_FORMATETC;
  }
  HRESULT STDMETHODCALLTYPE GetCanonicalFormatEtc(FORMATETC*, FORMATETC* out) override {
    if (out) out->ptd = nullptr;
    return DATA_S_SAMEFORMATETC;
  }
  // Explorer reports the outcome (performed drop effect, paste succeeded): accepted and ignored.
  HRESULT STDMETHODCALLTYPE SetData(FORMATETC*, STGMEDIUM* m, BOOL release) override {
    if (release && m) ReleaseStgMedium(m);
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE EnumFormatEtc(DWORD dir, IEnumFORMATETC** e) override {
    if (dir != DATADIR_GET) return E_NOTIMPL;
    if (HideFiles()) {
      std::vector<FORMATETC> some;
      for (const FORMATETC& x : fmts_)
        if (x.cfFormat != CF_FILECONTENTS && x.cfFormat != CF_FILEDESC) some.push_back(x);
      return SHCreateStdEnumFmtEtc(static_cast<UINT>(some.size()), some.data(), e);
    }
    return SHCreateStdEnumFmtEtc(static_cast<UINT>(fmts_.size()), fmts_.data(), e);
  }
  HRESULT STDMETHODCALLTYPE DAdvise(FORMATETC*, DWORD, IAdviseSink*, DWORD*) override { return OLE_E_ADVISENOTSUPPORTED; }
  HRESULT STDMETHODCALLTYPE DUnadvise(DWORD) override { return OLE_E_ADVISENOTSUPPORTED; }
  HRESULT STDMETHODCALLTYPE EnumDAdvise(IEnumSTATDATA**) override { return OLE_E_ADVISENOTSUPPORTED; }

 private:
  LONG refs_ = 1;
  Offer* offer_;
  std::vector<FORMATETC> fmts_;
  BOOL async_ = TRUE;
  BOOL inOp_ = FALSE;
};

// ---- drag source: drop on button release, cancel with Esc
class VDropSource : public IDropSource {
 public:
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (riid == IID_IUnknown || riid == IID_IDropSource) {
      *ppv = static_cast<IDropSource*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return InterlockedIncrement(&refs_); }
  ULONG STDMETHODCALLTYPE Release() override {
    LONG n = InterlockedDecrement(&refs_);
    if (n == 0) delete this;
    return n;
  }
  HRESULT STDMETHODCALLTYPE QueryContinueDrag(BOOL esc, DWORD keys) override {
    if (esc) return DRAGDROP_S_CANCEL;
    if (keys & (MK_LBUTTON | MK_RBUTTON)) return S_OK;
    GetCursorPos(&pt);
    shift = (keys & MK_SHIFT) != 0;
    if (CursorOverOwnWindow()) {
      own = true;  // released on the app itself: the app handles it at this point (see startDrag)
      return DRAGDROP_S_CANCEL;
    }
    return DRAGDROP_S_DROP;
  }
  HRESULT STDMETHODCALLTYPE GiveFeedback(DWORD) override {
    if (CursorOverOwnWindow()) {
      SetCursor(LoadCursorW(nullptr, IDC_ARROW));
      return S_OK;
    }
    return DRAGDROP_S_USEDEFAULTCURSORS;
  }

  bool own = false;
  bool shift = false;
  POINT pt{0, 0};

 private:
  LONG refs_ = 1;
};

// Self-test (no Explorer needed): reads the current offer back through the same COM interfaces
// Explorer uses, and reports names, sizes and an FNV-1a hash of each file's bytes.
static void RunSelfTest() {
  std::wstring out = L"{\"ok\":";
  IDataObject* obj = g_currentObj;
  if (!obj) {
    out += L"false,\"error\":\"no offer\"}";
  } else {
    obj->AddRef();
    out += L"true,\"isCurrent\":";
    out += OleIsCurrentClipboard(obj) == S_OK ? L"true" : L"false";
    out += L",\"items\":[";
    FORMATETC fd{static_cast<CLIPFORMAT>(CF_FILEDESC), nullptr, DVASPECT_CONTENT, -1, TYMED_HGLOBAL};
    STGMEDIUM m{};
    if (SUCCEEDED(obj->GetData(&fd, &m))) {
      auto* g = static_cast<FILEGROUPDESCRIPTORW*>(GlobalLock(m.hGlobal));
      for (UINT i = 0; i < g->cItems; i++) {
        const FILEDESCRIPTORW& d = g->fgd[i];
        bool dir = (d.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        uint64_t size = (static_cast<uint64_t>(d.nFileSizeHigh) << 32) | d.nFileSizeLow;
        uint64_t got = 0;
        uint32_t hash = 2166136261u;
        if (!dir) {
          FORMATETC fc{static_cast<CLIPFORMAT>(CF_FILECONTENTS), nullptr, DVASPECT_CONTENT, static_cast<LONG>(i), TYMED_ISTREAM};
          STGMEDIUM sm{};
          if (SUCCEEDED(obj->GetData(&fc, &sm))) {
            std::vector<unsigned char> buf(200000);  // odd size, like Explorer's varying reads
            for (;;) {
              ULONG n = 0;
              HRESULT hr = sm.pstm->Read(buf.data(), static_cast<ULONG>(buf.size()), &n);
              for (ULONG k = 0; k < n; k++) hash = (hash ^ buf[k]) * 16777619u;
              got += n;
              if (FAILED(hr) || n == 0) break;
            }
            ReleaseStgMedium(&sm);
          }
        }
        wchar_t line[MAX_PATH + 160];
        std::wstring name(d.cFileName);
        for (auto& c : name)
          if (c == L'\\') c = L'/';
        swprintf(line, MAX_PATH + 160, L"%s{\"name\":\"%s\",\"dir\":%s,\"size\":%llu,\"read\":%llu,\"hash\":%u}", i ? L"," : L"", name.c_str(),
                 dir ? L"true" : L"false", static_cast<unsigned long long>(size), static_cast<unsigned long long>(got), hash);
        out += line;
      }
      GlobalUnlock(m.hGlobal);
      ReleaseStgMedium(&m);
    }
    out += L"]}";
    obj->Release();
  }
  Request* r = new Request();
  r->selftest = true;
  r->report = out;
  Post(r);
}

struct DragMake {
  Offer* offer = nullptr;
  IStream* stream = nullptr;
  HANDLE ready = nullptr;
};

static LRESULT CALLBACK StaWndProc(HWND h, UINT msg, WPARAM w, LPARAM l) {
  if (msg == WM_WB_OFFER) {
    Offer* o = reinterpret_cast<Offer*>(l);
    uint32_t id = o->id;
    std::wstring marker = o->marker;
    VDataObject* obj = new VDataObject(o);
    HRESULT hr = OleSetClipboard(obj);
    g_lastHr = hr;
    if (g_currentObj) g_currentObj->Release();
    g_currentObj = obj;  // keeps our reference (also used by the self-test)
    g_currentOffer = id;
    std::lock_guard<std::mutex> lk(g_mu);
    g_currentMarker = marker;
    return 0;
  }
  if (msg == WM_WB_SELFTEST) {
    RunSelfTest();
    return 0;
  }
  if (msg == WM_WB_DRAG) {
    // The data object lives on this thread (its reads wait for JS); the UI thread drags a proxy of it.
    DragMake* m = reinterpret_cast<DragMake*>(l);
    VDataObject* obj = new VDataObject(m->offer);
    if (FAILED(CoMarshalInterThreadInterfaceInStream(IID_IDataObject, static_cast<IDataObject*>(obj), &m->stream))) m->stream = nullptr;
    obj->Release();  // the marshaled reference keeps it alive
    SetEvent(m->ready);
    return 0;
  }
  return DefWindowProcW(h, msg, w, l);
}

static DWORD WINAPI StaMain(LPVOID ready) {
  OleInitialize(nullptr);
  WNDCLASSW wc{};
  wc.lpfnWndProc = StaWndProc;
  wc.hInstance = GetModuleHandleW(nullptr);
  wc.lpszClassName = L"SSHWorkbenchVirtualClip";
  RegisterClassW(&wc);
  g_staWnd = CreateWindowExW(0, wc.lpszClassName, L"", 0, 0, 0, 0, 0, HWND_MESSAGE, nullptr, wc.hInstance, nullptr);
  SetEvent(static_cast<HANDLE>(ready));
  MSG m;
  while (GetMessageW(&m, nullptr, 0, 0) > 0) {
    TranslateMessage(&m);
    DispatchMessageW(&m);
  }
  return 0;
}

static bool EnsureSta() {
  if (g_staWnd) return true;
  HANDLE ready = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  HANDLE t = CreateThread(nullptr, 0, StaMain, ready, 0, &g_staThread);
  if (!t) return false;
  CloseHandle(t);
  WaitForSingleObject(ready, 5000);
  CloseHandle(ready);
  return g_staWnd != nullptr;
}

/** The clipboard currently holds our virtual offer (owner = OLE's window on our STA thread). */
static bool OwnedByVirtual() {
  if (!g_staThread) return false;
  HWND owner = GetClipboardOwner();
  return owner && GetWindowThreadProcessId(owner, nullptr) == g_staThread;
}

static void CallJs(napi_env env, napi_value cb, void*, void* data) {
  Request* r = static_cast<Request*>(data);
  if (!env || !cb) {
    if (!r->done) delete r;
    return;
  }
  napi_value obj, v, undef;
  p_napi_create_object(env, &obj);
  if (r->selftest) {
    p_napi_set_named_property(env, obj, "selftest", Str(env, r->report));
  } else if (r->dragEnd) {
    p_napi_create_uint32(env, r->offer, &v);
    p_napi_set_named_property(env, obj, "offer", v);
    p_napi_set_named_property(env, obj, "dragEnd", Bool(env, true));
    p_napi_create_uint32(env, r->effect, &v);
    p_napi_set_named_property(env, obj, "effect", v);
    p_napi_create_double(env, static_cast<double>(r->hr), &v);
    p_napi_set_named_property(env, obj, "hr", v);
  } else if (r->list) {
    p_napi_create_uint32(env, r->reqId, &v);
    p_napi_set_named_property(env, obj, "req", v);
    p_napi_create_uint32(env, r->offer, &v);
    p_napi_set_named_property(env, obj, "offer", v);
    p_napi_set_named_property(env, obj, "list", Bool(env, true));
  } else {
    p_napi_create_uint32(env, r->reqId, &v);
    p_napi_set_named_property(env, obj, "req", v);
    p_napi_create_uint32(env, r->offer, &v);
    p_napi_set_named_property(env, obj, "offer", v);
    p_napi_create_uint32(env, r->index, &v);
    p_napi_set_named_property(env, obj, "index", v);
    p_napi_create_double(env, static_cast<double>(r->offset), &v);
    p_napi_set_named_property(env, obj, "offset", v);
    p_napi_create_uint32(env, r->length, &v);
    p_napi_set_named_property(env, obj, "length", v);
    p_napi_set_named_property(env, obj, "close", Bool(env, r->close));
  }
  p_napi_get_undefined(env, &undef);
  napi_value result;
  p_napi_call_function(env, undef, cb, 1, &obj, &result);
  if (!r->done) delete r;  // reads are owned (and freed) by the waiting stream
}

// setVirtualHandler(fn): fn({ req, offer, index, offset, length, close } | { selftest })
static napi_value SetVirtualHandler(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  p_napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) return Throw(env, "setVirtualHandler(fn)");
  if (g_tsfn) return Bool(env, true);
  napi_value name;
  p_napi_create_string_utf8(env, "wbclip-virtual", 14, &name);
  if (p_napi_create_threadsafe_function(env, argv[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr, CallJs, &g_tsfn) != 0)
    return Throw(env, "cannot create the virtual file handler");
  p_napi_unref_threadsafe_function(env, g_tsfn);  // never keeps the process alive
  return Bool(env, true);
}

static bool GetNum(napi_env env, napi_value obj, const char* key, double* out) {
  napi_value v;
  return p_napi_get_named_property(env, obj, key, &v) == 0 && p_napi_get_value_double(env, v, out) == 0;
}

/** { name, size, mtime, dir }[] -> items; false on a bad name. */
static bool ParseItems(napi_env env, napi_value arr, std::vector<VItem>* out) {
  uint32_t n = 0;
  p_napi_get_array_length(env, arr, &n);
  for (uint32_t i = 0; i < n; i++) {
    napi_value el, v;
    p_napi_get_element(env, arr, i, &el);
    VItem it;
    double size = 0, mtime = 0;
    bool dir = false;
    if (p_napi_get_named_property(env, el, "name", &v) != 0 || !GetWString(env, v, &it.name) || it.name.empty() || it.name.size() >= MAX_PATH)
      return false;
    GetNum(env, el, "size", &size);
    GetNum(env, el, "mtime", &mtime);
    if (p_napi_get_named_property(env, el, "dir", &v) == 0) p_napi_get_value_bool(env, v, &dir);
    it.size = static_cast<uint64_t>(size);
    it.mtimeMs = static_cast<int64_t>(mtime);
    it.dir = dir;
    out->push_back(std::move(it));
  }
  return true;
}

// offerVirtual(offerId, marker, text, items: { name, size, mtime, dir }[]): true (applied asynchronously)
static napi_value OfferVirtual(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4] = {nullptr, nullptr, nullptr, nullptr};
  p_napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 4) return Throw(env, "offerVirtual(id, marker, text, items)");
  if (!g_tsfn) return Throw(env, "setVirtualHandler first");
  Offer* o = new Offer();
  uint32_t id = 0;
  p_napi_get_value_uint32(env, argv[0], &id);
  o->id = id;
  if (!GetWString(env, argv[1], &o->marker) || !GetWString(env, argv[2], &o->text)) {
    delete o;
    return Throw(env, "marker and text must be strings");
  }
  if (!ParseItems(env, argv[3], &o->items)) {
    delete o;
    return Throw(env, "item names must be non-empty and shorter than MAX_PATH");
  }
  if (!EnsureSta()) {
    delete o;
    return Throw(env, "cannot start the clipboard thread");
  }
  if (!PostMessageW(g_staWnd, WM_WB_OFFER, 0, reinterpret_cast<LPARAM>(o))) {
    delete o;
    return Throw(env, "cannot post to the clipboard thread");
  }
  return Bool(env, true);
}

// respond(req, data: Buffer | null): answers a read request (null = read failed)
static napi_value Respond(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  p_napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  uint32_t req = 0;
  if (argc < 2 || p_napi_get_value_uint32(env, argv[0], &req) != 0) return Throw(env, "respond(req, data)");
  void* data = nullptr;
  size_t len = 0;
  bool ok = p_napi_get_buffer_info(env, argv[1], &data, &len) == 0;
  std::lock_guard<std::mutex> l(g_mu);
  auto it = g_pending.find(req);
  if (it == g_pending.end()) return Bool(env, false);  // timed out or cancelled meanwhile
  Request* r = it->second;
  if (ok) r->data.assign(static_cast<char*>(data), static_cast<char*>(data) + len);
  else r->failed = true;
  SetEvent(r->done);
  return Bool(env, true);
}

// startDrag(offerId, marker, text, items): drags virtual files, like webContents.startDrag does for real
// files: DoDragDrop runs here, on the UI thread, and returns when the drag is over (JS waits meanwhile).
// Returns { effect, own, shift, x, y }: effect != 0 = dropped elsewhere (Explorer); own = released on the
// app itself at screen point x, y (physical pixels); effect 0 and !own = cancelled or button already up.
static napi_value StartDrag(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4] = {nullptr, nullptr, nullptr, nullptr};
  p_napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 4) return Throw(env, "startDrag(id, marker, text, items)");
  if (!g_tsfn) return Throw(env, "setVirtualHandler first");
  Offer* o = new Offer();
  p_napi_get_value_uint32(env, argv[0], &o->id);
  o->drag = true;
  if (!GetWString(env, argv[1], &o->marker) || !GetWString(env, argv[2], &o->text) || !ParseItems(env, argv[3], &o->items)) {
    delete o;
    return Throw(env, "bad arguments");
  }
  napi_value res, v;
  p_napi_create_object(env, &res);
  auto put = [&](const char* k, double x) {
    p_napi_create_double(env, x, &v);
    p_napi_set_named_property(env, res, k, v);
  };
  int vk = GetSystemMetrics(SM_SWAPBUTTON) ? VK_RBUTTON : VK_LBUTTON;
  if (!(GetAsyncKeyState(vk) & 0x8000) || !EnsureSta()) {
    delete o;  // button released while the files were being listed
    put("effect", 0);
    p_napi_set_named_property(env, res, "own", Bool(env, false));
    return res;
  }
  HRESULT init = OleInitialize(nullptr);  // already done by Chromium on this thread: just a reference
  DragMake* m = new DragMake();
  m->offer = o;
  m->ready = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (!PostMessageW(g_staWnd, WM_WB_DRAG, 0, reinterpret_cast<LPARAM>(m))) {
    CloseHandle(m->ready);
    delete m;
    delete o;
    if (SUCCEEDED(init)) OleUninitialize();
    return Throw(env, "cannot start the drag");
  }
  if (WaitForSingleObject(m->ready, 10000) != WAIT_OBJECT_0) {
    if (SUCCEEDED(init)) OleUninitialize();
    return Throw(env, "the clipboard thread does not answer");  // m is left to the STA thread (leaked)
  }
  IDataObject* proxy = nullptr;
  HRESULT hr = m->stream ? CoGetInterfaceAndReleaseStream(m->stream, IID_IDataObject, reinterpret_cast<void**>(&proxy)) : E_FAIL;
  CloseHandle(m->ready);
  delete m;
  if (FAILED(hr) || !proxy) {
    if (SUCCEEDED(init)) OleUninitialize();
    return Throw(env, "cannot prepare the drag");
  }
  VDropSource* src = new VDropSource();
  DWORD effect = DROPEFFECT_NONE;
  g_uiDragActive = true;
  hr = DoDragDrop(proxy, src, DROPEFFECT_COPY, &effect);
  g_uiDragActive = false;
  put("effect", hr == DRAGDROP_S_DROP ? effect : 0);
  p_napi_set_named_property(env, res, "own", Bool(env, src->own));
  p_napi_set_named_property(env, res, "shift", Bool(env, src->shift));
  put("x", src->pt.x);
  put("y", src->pt.y);
  src->Release();
  proxy->Release();
  if (SUCCEEDED(init)) OleUninitialize();
  return res;
}

// respondList(req, items | null): answers a list request of a drag offer (null = cannot list)
static napi_value RespondList(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  p_napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  uint32_t req = 0;
  if (argc < 2 || p_napi_get_value_uint32(env, argv[0], &req) != 0) return Throw(env, "respondList(req, items)");
  bool isArray = false;
  p_napi_is_array(env, argv[1], &isArray);
  std::vector<VItem> items;
  bool ok = isArray && ParseItems(env, argv[1], &items);
  std::lock_guard<std::mutex> l(g_mu);
  auto it = g_pending.find(req);
  if (it == g_pending.end()) return Bool(env, false);
  Request* r = it->second;
  if (ok) r->items = std::move(items);
  else r->failed = true;
  SetEvent(r->done);
  return Bool(env, true);
}

// virtualStatus(): { offer, hr, owned }
static napi_value VirtualStatus(napi_env env, napi_callback_info) {
  napi_value obj, v;
  p_napi_create_object(env, &obj);
  p_napi_create_uint32(env, g_currentOffer.load(), &v);
  p_napi_set_named_property(env, obj, "offer", v);
  p_napi_create_double(env, static_cast<double>(g_lastHr.load()), &v);
  p_napi_set_named_property(env, obj, "hr", v);
  p_napi_set_named_property(env, obj, "owned", Bool(env, OwnedByVirtual()));
  return obj;
}

// selfTest(): the report arrives later through the handler as { selftest: json }
static napi_value SelfTest(napi_env env, napi_callback_info) {
  if (!g_staWnd || !g_tsfn) return Throw(env, "nothing offered yet");
  PostMessageW(g_staWnd, WM_WB_SELFTEST, 0, 0);
  return Bool(env, true);
}

// ---------------------------------------------------------------- API

// readFiles(): { files: string[], move: boolean } | null
static napi_value ReadFiles(napi_env env, napi_callback_info) {
  ClipboardLock lock;
  if (!lock.ok()) return ThrowOpen(env, lock);
  HANDLE h = GetClipboardData(CF_HDROP);
  if (!h) return Null(env);
  HDROP drop = static_cast<HDROP>(GlobalLock(h));
  if (!drop) return Null(env);
  UINT count = DragQueryFileW(drop, 0xFFFFFFFF, nullptr, 0);
  napi_value arr;
  p_napi_create_array_with_length(env, count, &arr);
  for (UINT i = 0; i < count; i++) {
    UINT len = DragQueryFileW(drop, i, nullptr, 0);  // supports paths longer than MAX_PATH
    std::wstring path(len + 1, L'\0');
    DragQueryFileW(drop, i, path.data(), len + 1);
    path.resize(len);
    p_napi_set_element(env, arr, i, Str(env, path));
  }
  GlobalUnlock(h);

  bool move = false;
  if (HANDLE e = GetClipboardData(CF_PREFERRED_DROPEFFECT)) {
    if (DWORD* effect = static_cast<DWORD*>(GlobalLock(e))) {
      move = (*effect & DROPEFFECT_MOVE) != 0;
      GlobalUnlock(e);
    }
  }
  napi_value obj;
  p_napi_create_object(env, &obj);
  p_napi_set_named_property(env, obj, "files", arr);
  p_napi_set_named_property(env, obj, "move", Bool(env, move));
  return obj;
}

// writeFiles(paths: string[], move: boolean, marker?: string): true
static napi_value WriteFiles(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3] = {nullptr, nullptr, nullptr};
  p_napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 2) return Throw(env, "writeFiles(paths, move, marker?)");
  uint32_t n = 0;
  if (p_napi_get_array_length(env, argv[0], &n) != 0 || n == 0) return Throw(env, "paths must be a non-empty array");
  bool move = false;
  p_napi_get_value_bool(env, argv[1], &move);
  std::wstring marker;
  if (argc >= 3 && argv[2]) GetWString(env, argv[2], &marker);

  // DROPFILES header followed by NUL-separated wide paths and a final extra NUL.
  std::wstring list;
  for (uint32_t i = 0; i < n; i++) {
    napi_value el;
    std::wstring s;
    p_napi_get_element(env, argv[0], i, &el);
    if (!GetWString(env, el, &s) || s.empty()) return Throw(env, "paths must be non-empty strings");
    list.append(s);
    list.push_back(L'\0');
  }
  list.push_back(L'\0');
  std::vector<char> buf(sizeof(DROPFILES) + list.size() * sizeof(wchar_t));
  DROPFILES* df = reinterpret_cast<DROPFILES*>(buf.data());
  df->pFiles = sizeof(DROPFILES);
  df->fWide = TRUE;
  memcpy(buf.data() + sizeof(DROPFILES), list.data(), list.size() * sizeof(wchar_t));

  ClipboardLock lock;
  if (!lock.ok()) return ThrowOpen(env, lock);
  EmptyClipboard();
  HGLOBAL hDrop = AllocCopy(buf.data(), buf.size());
  DWORD effect = move ? DROPEFFECT_MOVE : (DROPEFFECT_COPY | DROPEFFECT_LINK);
  HGLOBAL hEffect = AllocCopy(&effect, sizeof(effect));
  if (!hDrop || !hEffect || !SetClipboardData(CF_HDROP, hDrop)) return Throw(env, "SetClipboardData(CF_HDROP) failed");
  SetClipboardData(CF_PREFERRED_DROPEFFECT, hEffect);
  if (!marker.empty()) {
    if (HGLOBAL hm = AllocCopy(marker.c_str(), (marker.size() + 1) * sizeof(wchar_t))) SetClipboardData(CF_WB_MARKER, hm);
  }
  return Bool(env, true);
}

// writeMarker(marker: string, text: string): true — remote files: our marker + plain text paths.
static napi_value WriteMarker(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  p_napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::wstring marker, text;
  if (argc < 2 || !GetWString(env, argv[0], &marker) || !GetWString(env, argv[1], &text)) return Throw(env, "writeMarker(marker, text)");
  ClipboardLock lock;
  if (!lock.ok()) return ThrowOpen(env, lock);
  EmptyClipboard();
  HGLOBAL hm = AllocCopy(marker.c_str(), (marker.size() + 1) * sizeof(wchar_t));
  HGLOBAL ht = AllocCopy(text.c_str(), (text.size() + 1) * sizeof(wchar_t));
  if (!hm || !ht || !SetClipboardData(CF_WB_MARKER, hm) || !SetClipboardData(CF_UNICODETEXT, ht)) return Throw(env, "SetClipboardData failed");
  return Bool(env, true);
}

// readMarker(): string | null
static napi_value ReadMarker(napi_env env, napi_callback_info) {
  if (!IsClipboardFormatAvailable(CF_WB_MARKER)) return Null(env);
  // our own virtual offer: answer from memory (reading it would ask our clipboard thread to render it)
  if (OwnedByVirtual()) {
    std::lock_guard<std::mutex> l(g_mu);
    return Str(env, g_currentMarker);
  }
  ClipboardLock lock;
  if (!lock.ok()) return Null(env);
  HANDLE h = GetClipboardData(CF_WB_MARKER);
  if (!h) return Null(env);
  const wchar_t* p = static_cast<const wchar_t*>(GlobalLock(h));
  if (!p) return Null(env);
  size_t max = GlobalSize(h) / sizeof(wchar_t);
  std::wstring s(p, wcsnlen(p, max));
  GlobalUnlock(h);
  return Str(env, s);
}

// hasFiles(): boolean — cheap, does not open the clipboard
static napi_value HasFiles(napi_env env, napi_callback_info) {
  return Bool(env, IsClipboardFormatAvailable(CF_HDROP) != FALSE);
}

// sequence(): number — changes every time any app writes the clipboard
static napi_value Sequence(napi_env env, napi_callback_info) {
  napi_value v;
  p_napi_create_uint32(env, GetClipboardSequenceNumber(), &v);
  return v;
}

// ---------------------------------------------------------------- DPAPI
// Used for "Ricorda su questo PC": the vault key is bound to the current Windows user on this PC.
// Unlike Electron safeStorage it doesn't depend on a key in Chromium's profile (written lazily).
static const wchar_t kEntropy[] = L"SSHWorkbench.vault.v1";

static napi_value Dpapi(napi_env env, napi_callback_info info, bool protect) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  p_napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  void* data = nullptr;
  size_t len = 0;
  if (argc < 1 || p_napi_get_buffer_info(env, argv[0], &data, &len) != 0) return Throw(env, "expected a Buffer");
  DATA_BLOB in{static_cast<DWORD>(len), static_cast<BYTE*>(data)};
  DATA_BLOB entropy{static_cast<DWORD>(sizeof(kEntropy)), reinterpret_cast<BYTE*>(const_cast<wchar_t*>(kEntropy))};
  DATA_BLOB out{0, nullptr};
  BOOL ok = protect ? CryptProtectData(&in, L"SSH Workbench", &entropy, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &out)
                    : CryptUnprotectData(&in, nullptr, &entropy, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &out);
  if (!ok) {
    char msg[64];
    snprintf(msg, sizeof msg, "DPAPI error %lu", GetLastError());
    return Throw(env, msg);
  }
  napi_value result;
  void* copy = nullptr;
  p_napi_create_buffer_copy(env, out.cbData, out.pbData, &copy, &result);
  SecureZeroMemory(out.pbData, out.cbData);
  LocalFree(out.pbData);
  return result;
}

// protect(buf): Buffer — CryptProtectData for the current user
static napi_value Protect(napi_env env, napi_callback_info info) { return Dpapi(env, info, true); }
// unprotect(buf): Buffer — throws on another PC / user
static napi_value Unprotect(napi_env env, napi_callback_info info) { return Dpapi(env, info, false); }

// ---------------------------------------------------------------- registration
extern "C" __declspec(dllexport) int32_t node_api_module_get_api_version_v1() { return 8; }

extern "C" __declspec(dllexport) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  if (!ResolveNapi()) return exports;  // host without Node-API: nothing exported
  CF_FILEDESC = RegisterClipboardFormatW(CFSTR_FILEDESCRIPTORW);
  CF_FILECONTENTS = RegisterClipboardFormatW(CFSTR_FILECONTENTS);
  struct Fn {
    const char* name;
    napi_callback cb;
  } fns[] = {{"readFiles", ReadFiles}, {"writeFiles", WriteFiles}, {"writeMarker", WriteMarker},
             {"readMarker", ReadMarker}, {"hasFiles", HasFiles},   {"sequence", Sequence},
             {"protect", Protect},       {"unprotect", Unprotect},
             {"setVirtualHandler", SetVirtualHandler}, {"offerVirtual", OfferVirtual}, {"respond", Respond},
             {"virtualStatus", VirtualStatus}, {"selfTest", SelfTest}, {"startDrag", StartDrag}, {"respondList", RespondList}};
  for (const Fn& f : fns) {
    napi_value fn;
    p_napi_create_function(env, f.name, strlen(f.name), f.cb, nullptr, &fn);
    p_napi_set_named_property(env, exports, f.name, fn);
  }
  return exports;
}

BOOL APIENTRY DllMain(HMODULE, DWORD, LPVOID) { return TRUE; }
