#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <userenv.h>
#include <objbase.h>
#include <sddl.h>
#include <aclapi.h>
#include <algorithm>
#include <array>
#include <cwctype>
#include <filesystem>
#include <io.h>
#include <string>
#include <vector>

namespace {
constexpr DWORD restrictedActiveProcesses = 16;
constexpr SIZE_T restrictedProcessCommit = SIZE_T{512} * 1024 * 1024;
constexpr SIZE_T restrictedJobCommit = SIZE_T{1024} * 1024 * 1024;
constexpr DWORD restrictedExecutionMs = 60000; // Also capped by the host, including staging.

struct Handle {
  HANDLE value = nullptr;
  ~Handle() { if (value) CloseHandle(value); }
  Handle() = default;
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
};

struct Container {
  std::wstring name;
  PSID sid = nullptr;
  ~Container() {
    if (sid) {
      FreeSid(sid);
      DeleteAppContainerProfile(name.c_str());
    }
  }
};

struct Attributes {
  LPPROC_THREAD_ATTRIBUTE_LIST value = nullptr;
  ~Attributes() {
    if (value) {
      DeleteProcThreadAttributeList(value);
      HeapFree(GetProcessHeap(), 0, value);
    }
  }
  bool initialize(DWORD count) {
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, count, 0, &size);
    if (!size) return false;
    auto storage = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(HeapAlloc(GetProcessHeap(), 0, size));
    if (!storage) return false;
    if (!InitializeProcThreadAttributeList(storage, count, 0, &size)) {
      HeapFree(GetProcessHeap(), 0, storage);
      return false;
    }
    value = storage;
    return true;
  }
};

bool matchesContainer(HANDLE process, PSID expected) {
  Handle token;
  if (!OpenProcessToken(process, TOKEN_QUERY, &token.value)) return false;
  DWORD size = 0;
  BOOL contained = FALSE;
  if (!GetTokenInformation(token.value, TokenIsAppContainer, &contained, sizeof(contained), &size) || !contained)
    return false;
  DWORD lpac = 0;
  if (!GetTokenInformation(token.value, TokenIsLessPrivilegedAppContainer, &lpac, sizeof(lpac), &size) || !lpac)
    return false;
  GetTokenInformation(token.value, TokenAppContainerSid, nullptr, 0, &size);
  if (!size) return false;
  std::vector<BYTE> info(size);
  if (!GetTokenInformation(token.value, TokenAppContainerSid, info.data(), size, &size)) return false;
  const auto actual = reinterpret_cast<const TOKEN_APPCONTAINER_INFORMATION*>(info.data());
  if (!actual->TokenAppContainer || !EqualSid(expected, actual->TokenAppContainer)) return false;
  GetTokenInformation(token.value, TokenCapabilities, nullptr, 0, &size);
  if (!size) return false;
  info.resize(size);
  return GetTokenInformation(token.value, TokenCapabilities, info.data(), size, &size) &&
    reinterpret_cast<const TOKEN_GROUPS*>(info.data())->GroupCount == 0;
}

bool hostAlive() {
  DWORD bytes = 0;
  return PeekNamedPipe(GetStdHandle(STD_INPUT_HANDLE), nullptr, 0, nullptr, &bytes, nullptr) && bytes == 0;
}

bool report(const std::string& message) {
  const auto status = _get_osfhandle(3);
  if (status == -1 || status == -2) return false;
  DWORD written = 0;
  return WriteFile(reinterpret_cast<HANDLE>(status), message.data(), static_cast<DWORD>(message.size()), &written, nullptr)
    && written == message.size();
}

std::wstring quote(const std::wstring& argument) {
  std::wstring result = L"\"";
  size_t slashes = 0;
  for (auto c : argument) {
    if (c == L'\\') { ++slashes; continue; }
    result.append(c == L'"' ? 2 * slashes + 1 : slashes, L'\\');
    slashes = 0;
    result += c;
  }
  result.append(2 * slashes, L'\\');
  return result + L"\"";
}

struct Directories {
  wchar_t system[MAX_PATH]{}, windows[MAX_PATH]{};
  bool load() {
    const auto a = GetSystemDirectoryW(system, MAX_PATH), b = GetWindowsDirectoryW(windows, MAX_PATH);
    return a && a < MAX_PATH && b && b < MAX_PATH;
  }
};

struct LocalMemory {
  HLOCAL value = nullptr;
  ~LocalMemory() { if (value) LocalFree(value); }
};

struct Stage {
  std::wstring path;
  bool remove() {
    if (path.empty()) return true;
    std::error_code error;
    std::filesystem::remove_all(path, error);
    if (error) return false;
    path.clear();
    return true;
  }
  ~Stage() { remove(); }
};

std::wstring sidText(PSID sid) {
  LPWSTR text = nullptr;
  if (!ConvertSidToStringSidW(sid, &text)) return {};
  LocalMemory holder{text};
  return text;
}

std::wstring userSid() {
  Handle token;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value)) return {};
  DWORD size = 0;
  GetTokenInformation(token.value, TokenUser, nullptr, 0, &size);
  if (!size) return {};
  std::vector<BYTE> info(size);
  if (!GetTokenInformation(token.value, TokenUser, info.data(), size, &size)) return {};
  return sidText(reinterpret_cast<const TOKEN_USER*>(info.data())->User.Sid);
}

bool safeLocalPath(const std::wstring& path) {
  return path.size() > 3 && path[1] == L':' && path[2] == L'\\' &&
    path.find_first_of(L":", 2) == std::wstring::npos && GetDriveTypeW(path.substr(0, 3).c_str()) == DRIVE_FIXED;
}

bool samePath(const std::wstring& actual, const std::wstring& expected) {
  return CompareStringOrdinal(actual.c_str(), -1, expected.c_str(), -1, TRUE) == CSTR_EQUAL;
}

bool pinnedFile(HANDLE handle, const std::wstring& expected, BY_HANDLE_FILE_INFORMATION& info) {
  if (!GetFileInformationByHandle(handle, &info) ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) || GetFileType(handle) != FILE_TYPE_DISK) return false;
  std::array<wchar_t, 32768> resolved{};
  const auto n = GetFinalPathNameByHandleW(handle, resolved.data(), static_cast<DWORD>(resolved.size()), FILE_NAME_NORMALIZED);
  return n && n < resolved.size() && samePath(resolved.data(), L"\\\\?\\" + expected);
}

bool privateState(const std::wstring& path) {
  if (!safeLocalPath(path)) return false;
  Handle file;
  file.value = CreateFileW(path.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
    nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (file.value == INVALID_HANDLE_VALUE) { file.value = nullptr; return false; }
  BY_HANDLE_FILE_INFORMATION info{};
  if (!pinnedFile(file.value, path, info)) return false;
  PACL dacl = nullptr;
  PSID owner = nullptr;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (GetSecurityInfo(file.value, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
      &owner, nullptr, &dacl, nullptr, &descriptor) != ERROR_SUCCESS) return false;
  LocalMemory memory{descriptor};
  const auto current = userSid();
  if (current.empty() || !owner || sidText(owner) != current || !dacl || !dacl->AceCount) return false;
  for (DWORD i = 0; i < dacl->AceCount; ++i) {
    void* raw = nullptr;
    if (!GetAce(dacl, i, &raw)) return false;
    const auto type = static_cast<ACE_HEADER*>(raw)->AceType;
    if (type == ACCESS_DENIED_ACE_TYPE) continue;
    if (type != ACCESS_ALLOWED_ACE_TYPE) return false;
    const auto sid = sidText(&static_cast<ACCESS_ALLOWED_ACE*>(raw)->SidStart);
    if (sid != current && sid != L"S-1-5-18" && sid != L"S-1-5-32-544") return false;
  }
  return true;
}

bool createPrivateDirectory(const std::wstring& path, PSID guestSid = nullptr) {
  const auto owner = userSid(), guest = guestSid ? sidText(guestSid) : std::wstring();
  if (!safeLocalPath(path) || owner.empty() || (guestSid && guest.empty())) return false;
  auto acl = L"O:" + owner + L"D:P(A;OICI;FA;;;" + owner + L")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
  if (guestSid) acl += L"(A;OICI;GRGX;;;" + guest + L")";
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(acl.c_str(), SDDL_REVISION_1, &descriptor, nullptr)) return false;
  LocalMemory descriptorMemory{descriptor};
  SECURITY_ATTRIBUTES security{sizeof(SECURITY_ATTRIBUTES), descriptor, FALSE};
  return CreateDirectoryW(path.c_str(), &security) != FALSE;
}

bool replaceWorkspaceFile(const std::wstring& target, const std::wstring& stage) {
  if (!safeLocalPath(target) || !safeLocalPath(stage)) return false;
  const auto parent = target.substr(0, target.find_last_of(L'\\'));
  if (!samePath(parent, stage.substr(0, stage.find_last_of(L'\\'))) ||
      stage.substr(stage.find_last_of(L'\\') + 1).rfind(L".vain-patch-", 0) != 0) return false;
  Handle directory;
  directory.value = CreateFileW(parent.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
    OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (directory.value == INVALID_HANDLE_VALUE) { directory.value = nullptr; return false; }
  BY_HANDLE_FILE_INFORMATION info{};
  if (!pinnedFile(directory.value, parent, info) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) return false;
  for (const auto* path : {&target, &stage}) {
    Handle file;
    file.value = CreateFileW(path->c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (file.value == INVALID_HANDLE_VALUE) { file.value = nullptr; return false; }
    if (!pinnedFile(file.value, *path, info) || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
        info.nNumberOfLinks != 1) return false;
  }
  // Preserve the existing DACL and attributes. Never opt into ACL/merge error suppression.
  return ReplaceFileW(target.c_str(), stage.c_str(), nullptr, 0, nullptr, nullptr) != FALSE;
}

bool skipName(std::wstring name) {
  if (name.empty() || name.back() == L'.' || name.back() == L' ' ||
      name.find_first_of(L"\\/:?*\"<>|") != std::wstring::npos) return true;
  for (auto& c : name) {
    if (c < 32) return true;
    c = static_cast<wchar_t>(std::towlower(c));
  }
  const std::wstring ignored[] = { L".git", L".hg", L".svn", L".vain", L"node_modules", L".env", L".envrc",
    L".npmrc", L".netrc", L".ssh", L".aws", L".gnupg", L".config", L"id_rsa", L"id_ed25519",
    L".git-credentials", L".docker", L".kube", L".azure", L".vault-token", L".pypirc", L".pgpass", L".gem" };
  for (const auto& entry : ignored) if (name == entry) return true;
  if (name.rfind(L".env.", 0) == 0 || name.rfind(L".vain-patch-", 0) == 0) return true;
  auto dot = name.find_last_of(L'.');
  const auto suffix = dot == std::wstring::npos ? L"" : name.substr(dot);
  const auto device = name.substr(0, name.find(L'.'));
  return suffix == L".pem" || suffix == L".key" || suffix == L".p12" || suffix == L".pfx" ||
    device == L"con" || device == L"prn" || device == L"aux" || device == L"nul" ||
    device == L"conin$" || device == L"conout$" ||
    (device.size() == 4 && (device.rfind(L"com", 0) == 0 || device.rfind(L"lpt", 0) == 0) &&
      std::wstring(L"123456789\u00b9\u00b2\u00b3").find(device.back()) != std::wstring::npos);
}

struct Snapshot {
  unsigned entries = 0;
  unsigned long long bytes = 0;
  DWORD volume = 0;
  bool walk(const std::wstring& source, const std::wstring& target, unsigned depth) {
    if (!hostAlive() || depth > 32 || source.size() >= MAX_PATH - 3 || target.size() >= MAX_PATH - 3) return false;
    Handle dir;
    dir.value = CreateFileW(source.c_str(), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
      nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (dir.value == INVALID_HANDLE_VALUE) { dir.value = nullptr; return false; }
    BY_HANDLE_FILE_INFORMATION details{};
    if (!pinnedFile(dir.value, source, details) || !(details.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) return false;
    if (depth == 0) volume = details.dwVolumeSerialNumber;
    if (details.dwVolumeSerialNumber != volume || !CreateDirectoryW(target.c_str(), nullptr)) return false;
    WIN32_FIND_DATAW entry{};
    const auto find = FindFirstFileW((source + L"\\*").c_str(), &entry);
    if (find == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_FILE_NOT_FOUND;
    bool ok = true;
    do {
      if (!hostAlive() || ++entries > 12000) { ok = false; break; }
      if (skipName(entry.cFileName) || (entry.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE))) continue;
      const auto from = source + L"\\" + entry.cFileName, to = target + L"\\" + entry.cFileName;
      ok = entry.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY ? walk(from, to, depth + 1) : copy(from, to);
      if (!ok) break;
    } while (FindNextFileW(find, &entry));
    if (ok) ok = GetLastError() == ERROR_NO_MORE_FILES && pinnedFile(dir.value, source, details);
    FindClose(find);
    return ok;
  }
  bool copy(const std::wstring& source, const std::wstring& target, bool runtime = false) {
    Handle file;
    file.value = CreateFileW(source.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    if (file.value == INVALID_HANDLE_VALUE) { file.value = nullptr; return false; }
    BY_HANDLE_FILE_INFORMATION info{};
    if (!pinnedFile(file.value, source, info) || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) return false;
    if ((!runtime && info.dwVolumeSerialNumber != volume) || info.nNumberOfLinks != 1) return !runtime;
    const auto size = info.nFileSizeLow;
    if (info.nFileSizeHigh || size > (runtime ? 256u : 16u) * 1024 * 1024 ||
        (!runtime && bytes + size > 128ull * 1024 * 1024)) return false;
    Handle output;
    output.value = CreateFileW(target.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (output.value == INVALID_HANDLE_VALUE) { output.value = nullptr; return false; }
    std::array<BYTE, 65536> buffer{};
    DWORD total = 0;
    for (;;) {
      DWORD n = 0, count = 0;
      if (!hostAlive() || !ReadFile(file.value, buffer.data(), static_cast<DWORD>(buffer.size()), &n, nullptr)) return false;
      if (!n) break;
      if (n > size - total || !WriteFile(output.value, buffer.data(), n, &count, nullptr) || count != n) return false;
      total += n;
    }
    bytes += total;
    return total == size && pinnedFile(file.value, source, info) && info.nNumberOfLinks == 1;
  }
};

bool launch(const Directories& os, const std::wstring& executable, const std::wstring& cwd,
    const std::vector<std::wstring>& args, const Container* container, bool visible, DWORD deadline, DWORD& code,
    bool& timedOut) {
  Handle job;
  job.value = CreateJobObjectW(nullptr, nullptr);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (container) {
    limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS |
      JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_JOB_MEMORY;
    limits.BasicLimitInformation.ActiveProcessLimit = restrictedActiveProcesses;
    limits.ProcessMemoryLimit = restrictedProcessCommit;
    limits.JobMemoryLimit = restrictedJobCommit;
  }
  constexpr auto limitSize = static_cast<DWORD>(sizeof(limits));
  if (!job.value || !SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, limitSize)) return false;
  if (container) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION applied{};
    if (!QueryInformationJobObject(job.value, JobObjectExtendedLimitInformation, &applied, limitSize, nullptr) ||
        (applied.BasicLimitInformation.LimitFlags & limits.BasicLimitInformation.LimitFlags) != limits.BasicLimitInformation.LimitFlags ||
        applied.BasicLimitInformation.ActiveProcessLimit != restrictedActiveProcesses ||
        applied.ProcessMemoryLimit != restrictedProcessCommit || applied.JobMemoryLimit != restrictedJobCommit) return false;
  }
  SECURITY_CAPABILITIES capabilities{};
  DWORD lpac = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
  SECURITY_ATTRIBUTES inherit{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
  Handle input, output, error;
  input.value = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit, OPEN_EXISTING, 0, nullptr);
  if (input.value == INVALID_HANDLE_VALUE) { input.value = nullptr; return false; }
  const auto current = GetCurrentProcess();
  const auto duplicate = [&](DWORD stream, Handle& result) {
    return DuplicateHandle(current, GetStdHandle(stream), current, &result.value, 0, TRUE, DUPLICATE_SAME_ACCESS);
  };
  if (visible && (!duplicate(STD_OUTPUT_HANDLE, output) || !duplicate(STD_ERROR_HANDLE, error))) return false;
  if (!visible) {
    output.value = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit, OPEN_EXISTING, 0, nullptr);
    if (output.value == INVALID_HANDLE_VALUE) { output.value = nullptr; return false; }
  }
  HANDLE handles[] = { input.value, output.value, error.value };
  Attributes attributes;
  if (!attributes.initialize(container ? 4 : 2) ||
      !UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
        handles, (visible ? 3 : 2) * sizeof(HANDLE), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
        &job.value, sizeof(job.value), nullptr, nullptr)) return false;
  if (container) {
    capabilities.AppContainerSid = container->sid;
    if (!UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
          &capabilities, sizeof(capabilities), nullptr, nullptr) ||
        !UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
          &lpac, sizeof(lpac), nullptr, nullptr)) return false;
  }
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = input.value;
  startup.StartupInfo.hStdOutput = output.value;
  startup.StartupInfo.hStdError = visible ? error.value : output.value;
  startup.lpAttributeList = attributes.value;
  PROCESS_INFORMATION process{};
  std::wstring command = quote(executable);
  for (const auto& arg : args) command += L" " + quote(arg);
  const std::wstring path = container ? executable.substr(0, executable.find_last_of(L'\\')) : os.system;
  std::wstring environment = L"PATH=" + path;
  environment.push_back(L'\0');
  environment += L"SystemRoot=" + std::wstring(os.windows);
  environment.push_back(L'\0'); // data() supplies the second NUL.
  if (!hostAlive() || !CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, TRUE,
    EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
    environment.data(), cwd.c_str(), &startup.StartupInfo, &process)) return false;
  Handle child, thread;
  child.value = process.hProcess;
  thread.value = process.hThread;
  BOOL assigned = FALSE;
  if (!IsProcessInJob(child.value, job.value, &assigned) || !assigned ||
      (container && !matchesContainer(child.value, container->sid)) || !hostAlive()) return false;
  const auto start = GetTickCount64();
  if (ResumeThread(thread.value) == static_cast<DWORD>(-1)) return false;
  if (visible && !report("ready\n")) return false;
  for (;;) {
    if (!hostAlive()) return false;
    const auto elapsed = GetTickCount64() - start;
    if (deadline && elapsed >= deadline) {
      timedOut = true;
      break;
    }
    const DWORD interval = deadline && deadline - elapsed < 50 ? static_cast<DWORD>(deadline - elapsed) : 50;
    const auto wait = WaitForSingleObject(child.value, interval);
    if (wait == WAIT_TIMEOUT) continue;
    if (wait != WAIT_OBJECT_0 || !GetExitCodeProcess(child.value, &code)) return false;
    break;
  }
  if (!TerminateJobObject(job.value, 1)) return false;
  // Do not report completion while detached descendants still hold handles.
  for (unsigned attempt = 0; attempt < 100; ++attempt) {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION status{};
    if (!QueryInformationJobObject(job.value, JobObjectBasicAccountingInformation, &status, sizeof(status), nullptr)) return false;
    if (status.ActiveProcesses == 0) return true;
    Sleep(10);
  }
  return false;
}

int run(int argc, wchar_t** argv, DWORD& code, bool& timedOut) {
  Directories os;
  if (!os.load()) return 2;
  const std::wstring mode = argc > 1 ? argv[1] : L"";
  if (mode == L"--personal" && argc >= 5) {
    const std::wstring cwd = argv[2], node = argv[3], command = argv[4];
    if (command.empty() || command.find_first_not_of(L"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.") != std::wstring::npos ||
        !safeLocalPath(node) || !safeLocalPath(cwd)) return 2;
    const auto executable = samePath(command, L"node") || samePath(command, L"node.exe") ? node :
      std::wstring(os.system) + L"\\" + command + (command.ends_with(L".exe") ? L"" : L".exe");
    Handle dir;
    dir.value = CreateFileW(cwd.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
      OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (dir.value == INVALID_HANDLE_VALUE) { dir.value = nullptr; return 2; }
    BY_HANDLE_FILE_INFORMATION info{};
    if (!pinnedFile(dir.value, cwd, info) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) return 2;
    return launch(os, executable, cwd, {argv + 5, argv + argc}, nullptr, true, 0, code, timedOut) ? 0 : 2;
  }
  if (mode != L"--restricted-node" || argc < 7) return 2;
  const std::wstring source = argv[2], relative = argv[3], stage = argv[4], node = argv[5];
  if (!safeLocalPath(source) || !safeLocalPath(stage) || !safeLocalPath(node) || relative.find_first_of(L"\\:") != std::wstring::npos)
    return 2;
  const auto parent = stage.substr(0, stage.find_last_of(L'\\'));
  if (!privateState(parent)) return 2;
  Handle outer;
  outer.value = CreateFileW(parent.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
    OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (outer.value == INVALID_HANDLE_VALUE) { outer.value = nullptr; return 2; }
  BY_HANDLE_FILE_INFORMATION outerInfo{};
  if (!pinnedFile(outer.value, parent, outerInfo) || !(outerInfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) return 2;
  std::wstring cwdSuffix;
  if (relative != L".") {
    for (size_t start = 0; start < relative.size();) {
      const auto end = relative.find(L'/', start);
      const auto part = relative.substr(start, end == std::wstring::npos ? end : end - start);
      if (part == L"." || part == L".." || skipName(part)) return 2;
      cwdSuffix += L"\\" + part;
      if (end == std::wstring::npos) break;
      start = end + 1;
    }
  }
  GUID id{};
  wchar_t guid[40]{};
  if (FAILED(CoCreateGuid(&id)) || !StringFromGUID2(id, guid, 40)) return 2;
  Container container{L"Vain.Run." + std::wstring(guid + 1, 36)};
  if (FAILED(CreateAppContainerProfile(container.name.c_str(), L"Vain restricted run", L"Vain disposable sandbox",
    nullptr, 0, &container.sid))) { container.sid = nullptr; return 2; }
  // New staging directory only. Never set an ACL on source, the host Node, or an ancestor.
  if (!createPrivateDirectory(stage, container.sid)) return 2;
  Stage staged{stage};
  Handle directory;
  directory.value = CreateFileW(stage.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
    nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (directory.value == INVALID_HANDLE_VALUE) { directory.value = nullptr; return 2; }
  DWORD flags = 0;
  BY_HANDLE_FILE_INFORMATION details{};
  if (!pinnedFile(directory.value, stage, details) ||
      !GetVolumeInformationByHandleW(directory.value, nullptr, 0, nullptr, nullptr, &flags, nullptr, 0) ||
      !(flags & FILE_PERSISTENT_ACLS)) return 2;
  const auto snapshot = stage + L"\\workspace", runtime = stage + L"\\runtime";
  const auto executable = runtime + L"\\node.exe";
  Snapshot copy;
  if (!copy.walk(source, snapshot, 0) || !CreateDirectoryW(runtime.c_str(), nullptr) ||
      !copy.copy(node, executable, true)) return 2;
  const auto cwd = snapshot + cwdSuffix;
  // Use only helper-created paths for the write probes. A repository-controlled
  // name, nonexistent file, sharing error, or arbitrary Node exception is not evidence.
  const auto probe = runtime + L"\\probe.txt";
  {
    Handle file;
    file.value = CreateFileW(probe.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file.value == INVALID_HANDLE_VALUE) { file.value = nullptr; return 2; }
    constexpr char data[] = "vain-probe";
    constexpr auto length = static_cast<DWORD>(sizeof(data) - 1);
    DWORD written = 0;
    if (!WriteFile(file.value, data, length, &written, nullptr) || written != length) return 2;
  }
  // Run the staged runtime under the same policy before any requested argv.
  const std::vector<std::wstring> check{L"-e",
    L"const fs=require('node:fs');const [source,probe,absent,port]=process.argv.slice(1);"
    L"const denied=e=>e?.code==='EACCES'||e?.code==='EPERM';"
    L"function mustDeny(fn){try{fn()}catch(e){if(denied(e))return;throw e}process.exit(1)}"
    L"fs.readdirSync('.');if(fs.readFileSync(probe,'utf8')!=='vain-probe')process.exit(1);"
    L"mustDeny(()=>fs.readdirSync(source));mustDeny(()=>fs.closeSync(fs.openSync(probe,'r+')));"
    L"mustDeny(()=>fs.closeSync(fs.openSync(absent,'wx')));"
    L"const s=require('node:net').createConnection({host:'127.0.0.1',port:Number(port)});"
    L"s.once('connect',()=>process.exit(1));s.once('error',e=>process.exit(denied(e)?0:1));"
    L"setTimeout(()=>process.exit(1),2000);", source, probe, runtime + L"\\probe-create", argv[6]};
  DWORD checked = 1;
  bool probeTimedOut = false;
  if (!launch(os, executable, cwd, check, &container, false, 3500, checked, probeTimedOut) ||
      probeTimedOut || checked != 0) return 2;
  const bool finished = launch(os, executable, cwd, {argv + 7, argv + argc}, &container, true, restrictedExecutionMs, code, timedOut);
  CloseHandle(directory.value);
  directory.value = nullptr;
  return finished && staged.remove() ? 0 : 2;
}
}

int wmain(int argc, wchar_t** argv) {
  if (argc == 3 && std::wstring(argv[1]) == L"--state-check") return privateState(argv[2]) ? 0 : 2;
  if (argc == 3 && std::wstring(argv[1]) == L"--stage-parent") return createPrivateDirectory(argv[2]) ? 0 : 2;
  if (argc == 4 && std::wstring(argv[1]) == L"--replace-file") return replaceWorkspaceFile(argv[2], argv[3]) ? 0 : 2;
  DWORD code = 0;
  bool timedOut = false;
  if (!hostAlive() || run(argc, argv, code, timedOut) ||
      !report(timedOut ? "timeout\n" : "exit:" + std::to_string(code) + "\n")) return 2;
  return 0;
}
