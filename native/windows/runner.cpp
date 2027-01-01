#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <userenv.h>
#include <shlobj.h>
#include <knownfolders.h>
#include <objbase.h>
#include <sddl.h>
#include <aclapi.h>
#include <winternl.h>
#include <algorithm>
#include <array>
#include <cstddef>
#include <cstring>
#include <cwctype>
#include <filesystem>
#include <io.h>
#include <iterator>
#include <string>
#include <vector>

namespace {
constexpr DWORD restrictedActiveProcesses = 16;
constexpr SIZE_T restrictedProcessCommit = SIZE_T{512} * 1024 * 1024;
constexpr SIZE_T restrictedJobCommit = SIZE_T{1024} * 1024 * 1024;
constexpr DWORD restrictedExecutionMs = 60000; // Also capped by the host, including staging.

struct Failure {
  const char* stage = "runner-start";
  DWORD code = 0;
  std::string detail;
  bool fail(const char* where, DWORD win32 = 0) {
    stage = where;
    code = win32;
    return false;
  }
  bool system(const char* where) { return fail(where, GetLastError()); }
  bool com(const char* where, HRESULT result) {
    return fail(where, HRESULT_FACILITY(result) == FACILITY_WIN32 ? HRESULT_CODE(result) : 0);
  }
  std::string status() const {
    return std::string("failure:") + stage + ":" + std::to_string(code) + "\n" + detail;
  }
};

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
  PSID capabilitySid = nullptr;
  ~Container() {
    if (capabilitySid) LocalFree(capabilitySid);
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
    if (!storage) { SetLastError(ERROR_NOT_ENOUGH_MEMORY); return false; }
    if (!InitializeProcThreadAttributeList(storage, count, 0, &size)) {
      const auto error = GetLastError();
      HeapFree(GetProcessHeap(), 0, storage);
      SetLastError(error);
      return false;
    }
    value = storage;
    return true;
  }
};

bool verifyLpac(HANDLE token, Failure& failure) {
  // TokenSecurityAttributes uses the native V1 layout (as in Chromium's
  // AccessToken), not the CLAIM structures with null-terminated names.
  struct Attribute {
    UNICODE_STRING name;
    USHORT type, reserved;
    ULONG flags, count;
    const ULONG64* values; // UINT64 arm of the native values union.
  };
  struct AttributesInfo {
    USHORT version, reserved;
    ULONG count;
    const Attribute* entries;
  };

  DWORD size = 0;
  if (GetTokenInformation(token, TokenSecurityAttributes, nullptr, 0, &size)) return failure.fail("token-lpac");
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER) return failure.system("token-lpac");
  if (size < sizeof(AttributesInfo)) return failure.fail("token-lpac", ERROR_INVALID_DATA);
  std::vector<BYTE> buffer(size);
  if (!GetTokenInformation(token, TokenSecurityAttributes, buffer.data(), size, &size))
    return failure.system("token-lpac");
  if (size < sizeof(AttributesInfo) || size > buffer.size()) return failure.fail("token-lpac", ERROR_INVALID_DATA);

  const auto contains = [&](const void* ptr, size_t bytes) {
    const auto address = reinterpret_cast<ULONG_PTR>(ptr);
    const auto base = reinterpret_cast<ULONG_PTR>(buffer.data());
    return address >= base && bytes <= size && address - base <= size - bytes;
  };
  AttributesInfo info{};
  std::memcpy(&info, buffer.data(), sizeof(info));
  if (info.version != 1 || info.count > size / sizeof(Attribute) ||
      (info.count && !contains(info.entries, info.count * sizeof(Attribute))))
    return failure.fail("token-lpac", ERROR_INVALID_DATA);

  // The actual LPAC token carries a nonzero WIN://NOALLAPPPKG UINT64.
  constexpr wchar_t name[] = L"WIN://NOALLAPPPKG";
  constexpr auto nameBytes = sizeof(name) - sizeof(wchar_t);
  bool verified = false;
  for (ULONG i = 0; i < info.count; ++i) {
    Attribute attribute{};
    std::memcpy(&attribute, reinterpret_cast<const BYTE*>(info.entries) + i * sizeof(Attribute), sizeof(attribute));
    if (attribute.name.Length != nameBytes) continue;
    if (!contains(attribute.name.Buffer, nameBytes)) return failure.fail("token-lpac", ERROR_INVALID_DATA);
    if (std::memcmp(attribute.name.Buffer, name, nameBytes) != 0) continue;
    ULONG64 value = 0;
    if (verified || attribute.type != CLAIM_SECURITY_ATTRIBUTE_TYPE_UINT64 || attribute.count != 1 ||
        (attribute.flags & CLAIM_SECURITY_ATTRIBUTE_DISABLED) || !contains(attribute.values, sizeof(value)))
      return failure.fail("token-lpac", ERROR_INVALID_DATA);
    std::memcpy(&value, attribute.values, sizeof(value));
    if (!value) return failure.fail("token-lpac");
    verified = true;
  }
  return verified || failure.fail("token-lpac");
}

bool matchesContainer(HANDLE process, PSID expected, Failure& failure) {
  Handle token;
  if (!OpenProcessToken(process, TOKEN_QUERY, &token.value)) return failure.system("token-open");
  DWORD size = 0;
  BOOL contained = FALSE;
  if (!GetTokenInformation(token.value, TokenIsAppContainer, &contained, sizeof(contained), &size))
    return failure.system("token-appcontainer");
  if (!contained) return failure.fail("token-appcontainer");
  if (!verifyLpac(token.value, failure)) return false;
  size = 0;
  if (GetTokenInformation(token.value, TokenAppContainerSid, nullptr, 0, &size)) return failure.fail("token-sid");
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER) return failure.system("token-sid");
  if (size < sizeof(TOKEN_APPCONTAINER_INFORMATION)) return failure.fail("token-sid");
  std::vector<BYTE> info(size);
  if (!GetTokenInformation(token.value, TokenAppContainerSid, info.data(), size, &size)) return failure.system("token-sid");
  const auto actual = reinterpret_cast<const TOKEN_APPCONTAINER_INFORMATION*>(info.data());
  if (!actual->TokenAppContainer || !EqualSid(expected, actual->TokenAppContainer)) return failure.fail("token-sid");
  size = 0;
  if (GetTokenInformation(token.value, TokenCapabilities, nullptr, 0, &size)) return failure.fail("token-capabilities");
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER) return failure.system("token-capabilities");
  if (size < offsetof(TOKEN_GROUPS, Groups)) return failure.fail("token-capabilities");
  info.resize(size);
  if (!GetTokenInformation(token.value, TokenCapabilities, info.data(), size, &size))
    return failure.system("token-capabilities");
  const auto capabilities = reinterpret_cast<const TOKEN_GROUPS*>(info.data());
  if (capabilities->GroupCount != 1) return failure.fail("token-capabilities");
  LPWSTR text = nullptr;
  if (!ConvertSidToStringSidW(capabilities->Groups[0].Sid, &text)) return failure.system("token-capabilities");
  const bool internetClient = std::wstring(text) == L"S-1-15-3-1";
  LocalFree(text);
  return internetClient || failure.fail("token-capabilities");
}

bool hostAlive() {
  DWORD bytes = 0;
  if (!PeekNamedPipe(GetStdHandle(STD_INPUT_HANDLE), nullptr, 0, nullptr, &bytes, nullptr)) return false;
  if (bytes == 0) return true;
  SetLastError(ERROR_INVALID_DATA);
  return false;
}

bool writeStatus(HANDLE status, const std::string& message) {
  DWORD written = 0;
  return WriteFile(status, message.data(), static_cast<DWORD>(message.size()), &written, nullptr)
    && written == message.size();
}

bool report(const std::string& message) {
  const auto status = _get_osfhandle(3);
  return status != -1 && status != -2 && writeStatus(reinterpret_cast<HANDLE>(status), message);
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
  bool load(Failure& failure) {
    const auto a = GetSystemDirectoryW(system, MAX_PATH);
    if (!a) return failure.system("system-directories");
    const auto b = GetWindowsDirectoryW(windows, MAX_PATH);
    if (!b) return failure.system("system-directories");
    return (a < MAX_PATH && b < MAX_PATH) || failure.fail("system-directories");
  }
};

bool launcherEnvironment(const Directories& os, const std::wstring& scratch, Failure& failure) {
  // Userenv/AppModel may consult the calling process's environment during
  // CreateAppContainerProfile/CreateProcessW, even with an explicit child block.
  const auto set = [&](const wchar_t* name, const wchar_t* value) {
    return SetEnvironmentVariableW(name, value) != FALSE || failure.system("launcher-environment");
  };
  const std::wstring drive(os.windows, 2);
  if (!set(L"SystemRoot", os.windows) || !set(L"windir", os.windows) || !set(L"SystemDrive", drive.c_str()) ||
      !set(L"TEMP", scratch.c_str()) || !set(L"TMP", scratch.c_str())) return false;
  Handle token;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value)) return failure.system("launcher-profile-token");
  wchar_t profile[MAX_PATH]{};
  DWORD size = MAX_PATH;
  if (!GetUserProfileDirectoryW(token.value, profile, &size)) return failure.system("launcher-profile-directory");
  if (!set(L"USERPROFILE", profile)) return false;
  const auto known = [&](REFKNOWNFOLDERID id, const wchar_t* variable, const char* stage) {
    PWSTR path = nullptr;
    const auto result = SHGetKnownFolderPath(id, KF_FLAG_DONT_VERIFY, nullptr, &path);
    const bool ready = FAILED(result) ? failure.com(stage, result)
      : (path && *path ? set(variable, path) : failure.fail(stage));
    CoTaskMemFree(path);
    return ready;
  };
  return known(FOLDERID_LocalAppData, L"LOCALAPPDATA", "launcher-local-appdata") &&
    known(FOLDERID_RoamingAppData, L"APPDATA", "launcher-roaming-appdata");
}

std::wstring childEnvironment(const Directories& os, const std::wstring& path, const std::wstring& guest) {
  // No inheritance, including for the probe. Guest profile/temp variables,
  // when needed by AppModel, point only to a read-only staged directory.
  std::wstring block;
  const auto add = [&](const wchar_t* name, const std::wstring& value) {
    block += name;
    block.push_back(L'=');
    block += value;
    block.push_back(L'\0');
  };
  if (!guest.empty()) {
    add(L"APPDATA", guest);
    add(L"LOCALAPPDATA", guest);
  }
  add(L"PATH", path);
  if (!guest.empty()) add(L"SystemDrive", std::wstring(os.windows, 2));
  add(L"SystemRoot", os.windows);
  if (!guest.empty()) {
    add(L"TEMP", guest);
    add(L"TMP", guest);
    add(L"USERPROFILE", guest);
    add(L"windir", os.windows);
  }
  return block; // data() supplies the second NUL.
}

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

bool privateAcl(HANDLE file, const char* stage, Failure& failure, PSID guestSid = nullptr) {
  PACL dacl = nullptr;
  PSID owner = nullptr;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  const auto status = GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
      &owner, nullptr, &dacl, nullptr, &descriptor);
  if (status != ERROR_SUCCESS) return failure.fail(stage, status);
  LocalMemory memory{descriptor};
  const auto current = userSid();
  if (current.empty() || !owner || sidText(owner) != current || !dacl || !dacl->AceCount) return failure.fail(stage);
  bool guestGranted = false;
  if (guestSid) {
    SECURITY_DESCRIPTOR_CONTROL control{};
    DWORD revision = 0;
    if (!GetSecurityDescriptorControl(descriptor, &control, &revision)) return failure.system(stage);
    if (!(control & SE_DACL_PROTECTED)) return failure.fail(stage);
  }
  for (DWORD i = 0; i < dacl->AceCount; ++i) {
    void* raw = nullptr;
    if (!GetAce(dacl, i, &raw)) return failure.system(stage);
    const auto header = static_cast<const ACE_HEADER*>(raw);
    if (header->AceType == ACCESS_DENIED_ACE_TYPE) continue;
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) return failure.fail(stage);
    const auto ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
    if (guestSid && EqualSid(guestSid, &ace->SidStart)) {
      if (ace->Mask != (FILE_GENERIC_READ | FILE_GENERIC_EXECUTE) ||
          header->AceFlags != (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)) return failure.fail(stage);
      guestGranted = true;
      continue;
    }
    const auto sid = sidText(&ace->SidStart);
    if (sid != current && sid != L"S-1-5-18" && sid != L"S-1-5-32-544") return failure.fail(stage);
  }
  return !guestSid || guestGranted || failure.fail(stage);
}

bool privateState(const std::wstring& path, Failure& failure) {
  if (!safeLocalPath(path)) return failure.fail("directory-path");
  Handle file;
  file.value = CreateFileW(path.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
    nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (file.value == INVALID_HANDLE_VALUE) { file.value = nullptr; return failure.system("stage-parent-open"); }
  BY_HANDLE_FILE_INFORMATION info{};
  if (!pinnedFile(file.value, path, info)) return failure.fail("stage-parent-pin");
  return privateAcl(file.value, "stage-parent-acl", failure);
}

bool openPrivateCreationParent(const std::wstring& path, Handle& directory, Failure& failure, bool requirePrivate) {
  if (!safeLocalPath(path)) return failure.fail("directory-path");
  const std::filesystem::path target(path);
  const auto parent = target.parent_path().wstring(), name = target.filename().wstring();
  if (name.empty() || name.back() == L'.' || name.back() == L' ' || name.find_first_of(L"/\\:") != std::wstring::npos)
    return failure.fail("directory-path");
  directory.value = CreateFileW(parent.c_str(), FILE_READ_ATTRIBUTES | (requirePrivate ? READ_CONTROL : 0),
    FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
    OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (directory.value == INVALID_HANDLE_VALUE) { directory.value = nullptr; return failure.system("directory-parent"); }
  BY_HANDLE_FILE_INFORMATION info{};
  if (!pinnedFile(directory.value, parent, info) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY))
    return failure.fail("directory-parent");
  return !requirePrivate || privateAcl(directory.value, "directory-parent", failure);
}

bool privateCreationAcl(LocalMemory& memory, Failure& failure, bool directory, PSID guestSid = nullptr) {
  // TokenUser, not TokenOwner: an elevated token's default owner can be Administrators.
  const auto owner = userSid(), guest = guestSid ? sidText(guestSid) : std::wstring();
  if (owner.empty() || (guestSid && guest.empty())) return failure.fail("directory-sid");
  const std::wstring ace = directory ? L"(A;OICI;FA;;;" : L"(A;;FA;;;";
  auto acl = L"O:" + owner + L"D:P" + ace + owner + L")" + ace + L"SY)" + ace + L"BA)";
  // Use file-specific rights for the effective and inherited NTFS ACEs.
  if (guestSid) acl += L"(A;OICI;FRFX;;;" + guest + L")";
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(acl.c_str(), SDDL_REVISION_1, &descriptor, nullptr))
    return failure.system("directory-acl");
  memory.value = descriptor;
  return true;
}

bool createPrivateDirectory(const std::wstring& path, Failure& failure, PSID guestSid = nullptr) {
  Handle directory;
  LocalMemory descriptor;
  if (!openPrivateCreationParent(path, directory, failure, false) ||
      !privateCreationAcl(descriptor, failure, true, guestSid)) return false;
  SECURITY_ATTRIBUTES security{sizeof(SECURITY_ATTRIBUTES), descriptor.value, FALSE};
  return CreateDirectoryW(path.c_str(), &security) != FALSE || failure.system("directory-create");
}

// Exit 3 means the exclusive CREATE_NEW collided; it never opens or changes
// the existing entry. Callers must still validate an existing file before use.
int createPrivateFile(const std::wstring& path, Failure& failure) {
  Handle directory, file;
  LocalMemory descriptor;
  if (!openPrivateCreationParent(path, directory, failure, true) ||
      !privateCreationAcl(descriptor, failure, false)) return 2;
  SECURITY_ATTRIBUTES security{sizeof(SECURITY_ATTRIBUTES), descriptor.value, FALSE};
  file.value = CreateFileW(path.c_str(), GENERIC_WRITE | READ_CONTROL | FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
    &security, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file.value == INVALID_HANDLE_VALUE) {
    const auto error = GetLastError();
    file.value = nullptr;
    return error == ERROR_FILE_EXISTS || error == ERROR_ALREADY_EXISTS ? 3 : 2;
  }
  BY_HANDLE_FILE_INFORMATION info{};
  if (!pinnedFile(file.value, path, info) || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
      info.nNumberOfLinks != 1 || !privateAcl(file.value, "state-file-acl", failure)) return 2;
  return 0;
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
  Failure& failure;
  unsigned entries = 0;
  unsigned long long bytes = 0;
  DWORD volume = 0;
  bool walk(const std::wstring& source, const std::wstring& target, unsigned depth) {
    if (!hostAlive()) return failure.system("watchdog");
    if (depth > 32 || source.size() >= MAX_PATH - 3 || target.size() >= MAX_PATH - 3)
      return failure.fail("snapshot-limit");
    Handle dir;
    dir.value = CreateFileW(source.c_str(), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
      nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (dir.value == INVALID_HANDLE_VALUE) { dir.value = nullptr; return failure.system("snapshot-open"); }
    BY_HANDLE_FILE_INFORMATION details{};
    if (!pinnedFile(dir.value, source, details) || !(details.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY))
      return failure.fail("snapshot-pin");
    if (depth == 0) volume = details.dwVolumeSerialNumber;
    if (details.dwVolumeSerialNumber != volume) return failure.fail("snapshot-volume");
    if (!CreateDirectoryW(target.c_str(), nullptr)) return failure.system("snapshot-create");
    WIN32_FIND_DATAW entry{};
    const auto find = FindFirstFileW((source + L"\\*").c_str(), &entry);
    if (find == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_FILE_NOT_FOUND || failure.system("snapshot-enumerate");
    bool ok = true;
    do {
      if (!hostAlive()) { ok = failure.system("watchdog"); break; }
      if (++entries > 12000) { ok = failure.fail("snapshot-limit"); break; }
      if (skipName(entry.cFileName) || (entry.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE))) continue;
      const auto from = source + L"\\" + entry.cFileName, to = target + L"\\" + entry.cFileName;
      ok = entry.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY ? walk(from, to, depth + 1) : copy(from, to);
      if (!ok) break;
    } while (FindNextFileW(find, &entry));
    if (ok && GetLastError() != ERROR_NO_MORE_FILES) ok = failure.system("snapshot-enumerate");
    if (ok && !pinnedFile(dir.value, source, details)) ok = failure.fail("snapshot-pin");
    FindClose(find);
    return ok;
  }
  bool copy(const std::wstring& source, const std::wstring& target, bool runtime = false) {
    Handle file;
    file.value = CreateFileW(source.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    if (file.value == INVALID_HANDLE_VALUE) {
      file.value = nullptr;
      return failure.system(runtime ? "runtime-open" : "snapshot-open");
    }
    BY_HANDLE_FILE_INFORMATION info{};
    if (!pinnedFile(file.value, source, info) || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY))
      return failure.fail(runtime ? "runtime-pin" : "snapshot-pin");
    if ((!runtime && info.dwVolumeSerialNumber != volume) || info.nNumberOfLinks != 1)
      return !runtime || failure.fail("runtime-links");
    const auto size = info.nFileSizeLow;
    if (info.nFileSizeHigh || size > (runtime ? 256u : 16u) * 1024 * 1024 ||
        (!runtime && bytes + size > 128ull * 1024 * 1024)) return failure.fail(runtime ? "runtime-limit" : "snapshot-limit");
    Handle output;
    output.value = CreateFileW(target.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (output.value == INVALID_HANDLE_VALUE) {
      output.value = nullptr;
      return failure.system(runtime ? "runtime-create" : "snapshot-create");
    }
    std::array<BYTE, 65536> buffer{};
    DWORD total = 0;
    for (;;) {
      DWORD n = 0, count = 0;
      if (!hostAlive()) return failure.system("watchdog");
      if (!ReadFile(file.value, buffer.data(), static_cast<DWORD>(buffer.size()), &n, nullptr))
        return failure.system(runtime ? "runtime-read" : "snapshot-read");
      if (!n) break;
      if (n > size - total) return failure.fail(runtime ? "runtime-size" : "snapshot-size");
      if (!WriteFile(output.value, buffer.data(), n, &count, nullptr))
        return failure.system(runtime ? "runtime-write" : "snapshot-write");
      if (count != n) return failure.fail(runtime ? "runtime-write" : "snapshot-write");
      total += n;
    }
    bytes += total;
    if (total != size) return failure.fail(runtime ? "runtime-size" : "snapshot-size");
    return (pinnedFile(file.value, source, info) && info.nNumberOfLinks == 1) ||
      failure.fail(runtime ? "runtime-pin" : "snapshot-pin");
  }
};

bool launch(const Directories& os, const std::wstring& executable, const std::wstring& cwd,
    const std::vector<std::wstring>& args, const Container* container, bool visible, DWORD deadline, DWORD& code,
    bool& timedOut, Failure& failure, const std::wstring& guest = {}, const std::wstring& capture = {}) {
  Handle job;
  job.value = CreateJobObjectW(nullptr, nullptr);
  if (!job.value) return failure.system("job-create");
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
  if (!SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, limitSize))
    return failure.system("job-limits-set");
  if (container) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION applied{};
    if (!QueryInformationJobObject(job.value, JobObjectExtendedLimitInformation, &applied, limitSize, nullptr))
      return failure.system("job-limits-query");
    if ((applied.BasicLimitInformation.LimitFlags & limits.BasicLimitInformation.LimitFlags) != limits.BasicLimitInformation.LimitFlags ||
        applied.BasicLimitInformation.ActiveProcessLimit != restrictedActiveProcesses ||
        applied.ProcessMemoryLimit != restrictedProcessCommit || applied.JobMemoryLimit != restrictedJobCommit)
      return failure.fail("job-limits-mismatch");
  }
  SECURITY_CAPABILITIES capabilities{};
  DWORD lpac = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
  SECURITY_ATTRIBUTES inherit{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
  Handle input, output, error;
  input.value = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit, OPEN_EXISTING, 0, nullptr);
  if (input.value == INVALID_HANDLE_VALUE) { input.value = nullptr; return failure.system("stdio"); }
  const auto current = GetCurrentProcess();
  const auto duplicate = [&](DWORD stream, Handle& result) {
    return DuplicateHandle(current, GetStdHandle(stream), current, &result.value, 0, TRUE, DUPLICATE_SAME_ACCESS);
  };
  if (visible && (!duplicate(STD_OUTPUT_HANDLE, output) || !duplicate(STD_ERROR_HANDLE, error))) return failure.system("stdio");
  if (!visible) {
    if (capture.empty()) output.value = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit, OPEN_EXISTING, 0, nullptr);
    else output.value = CreateFileW(capture.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (output.value == INVALID_HANDLE_VALUE) { output.value = nullptr; return failure.system("stdio"); }
  }
  HANDLE handles[] = { input.value, output.value, error.value };
  Attributes attributes;
  if (!attributes.initialize(container ? 4 : 2)) return failure.system("attribute-list");
  if (!UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
        handles, (visible ? 3 : 2) * sizeof(HANDLE), nullptr, nullptr)) return failure.system("attribute-handles");
  if (!UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
        &job.value, sizeof(job.value), nullptr, nullptr)) return failure.system("attribute-job");
  if (container) {
    capabilities.AppContainerSid = container->sid;
    SID_AND_ATTRIBUTES capability{};
    if (container->capabilitySid) {
      capability.Sid = container->capabilitySid;
      capability.Attributes = SE_GROUP_ENABLED;
      capabilities.Capabilities = &capability;
      capabilities.CapabilityCount = 1;
    }
    if (!UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
          &capabilities, sizeof(capabilities), nullptr, nullptr)) return failure.system("attribute-container");
    if (!UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
          &lpac, sizeof(lpac), nullptr, nullptr)) return failure.system("attribute-lpac");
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
  auto environment = childEnvironment(os, path, guest);
  if (!hostAlive()) return failure.system("watchdog");
  if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, TRUE,
    EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
    environment.data(), cwd.c_str(), &startup.StartupInfo, &process))
    return failure.system(visible ? "command-create-process" : "probe-create-process");
  Handle child, thread;
  child.value = process.hProcess;
  thread.value = process.hThread;
  BOOL assigned = FALSE;
  const auto queried = IsProcessInJob(child.value, job.value, &assigned);
  if (!queried || !assigned) {
    const auto errorCode = queried ? ERROR_SUCCESS : GetLastError();
    // Do not leave a suspended process behind if job membership could not be verified.
    TerminateProcess(child.value, 1);
    return failure.fail("job-membership", errorCode);
  }
  if (container && !matchesContainer(child.value, container->sid, failure)) return false;
  if (!hostAlive()) return failure.system("watchdog");
  const auto start = GetTickCount64();
  if (ResumeThread(thread.value) == static_cast<DWORD>(-1)) return failure.system("process-resume");
  if (visible && !report("ready\n")) return failure.fail("status-write");
  for (;;) {
    if (!hostAlive()) return failure.system("watchdog");
    const auto elapsed = GetTickCount64() - start;
    if (deadline && elapsed >= deadline) {
      timedOut = true;
      break;
    }
    const DWORD interval = deadline && deadline - elapsed < 50 ? static_cast<DWORD>(deadline - elapsed) : 50;
    const auto wait = WaitForSingleObject(child.value, interval);
    if (wait == WAIT_TIMEOUT) continue;
    if (wait == WAIT_FAILED) return failure.system("process-wait");
    if (wait != WAIT_OBJECT_0) return failure.fail("process-wait");
    if (!GetExitCodeProcess(child.value, &code)) return failure.system("process-exit");
    break;
  }
  if (!TerminateJobObject(job.value, 1)) return failure.system("job-terminate");
  // Do not report completion while detached descendants still hold handles.
  for (unsigned attempt = 0; attempt < 100; ++attempt) {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION status{};
    if (!QueryInformationJobObject(job.value, JobObjectBasicAccountingInformation, &status, sizeof(status), nullptr))
      return failure.system("job-drain");
    if (status.ActiveProcesses == 0) return true;
    Sleep(10);
  }
  return failure.fail("job-drain");
}

void captureProbeOutput(const std::wstring& path, Failure& failure) {
  if (path.empty()) return;
  Handle file;
  file.value = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file.value == INVALID_HANDLE_VALUE) { file.value = nullptr; return; }
  std::array<BYTE, 512> buffer{};
  DWORD n = 0;
  if (!ReadFile(file.value, buffer.data(), static_cast<DWORD>(buffer.size()), &n, nullptr) || !n) return;
  static constexpr char digits[] = "0123456789abcdef";
  std::string line = "probe-output:";
  line.reserve(line.size() + static_cast<size_t>(n) * 2 + 1);
  for (DWORD i = 0; i < n; ++i) { line.push_back(digits[buffer[i] >> 4]); line.push_back(digits[buffer[i] & 0xf]); }
  line.push_back('\n');
  failure.detail = std::move(line);
}

bool run(int argc, wchar_t** argv, DWORD& code, bool& timedOut, Failure& failure) {
  Directories os;
  if (!os.load(failure)) return false;
  const std::wstring mode = argc > 1 ? argv[1] : L"";
  if (mode == L"--personal" && argc >= 5) {
    const std::wstring cwd = argv[2], node = argv[3], command = argv[4];
    if (command.empty() || command.find_first_not_of(L"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.") != std::wstring::npos ||
        !safeLocalPath(node) || !safeLocalPath(cwd)) return false;
    const auto executable = samePath(command, L"node") || samePath(command, L"node.exe") ? node :
      std::wstring(os.system) + L"\\" + command + (command.ends_with(L".exe") ? L"" : L".exe");
    Handle dir;
    dir.value = CreateFileW(cwd.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
      OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (dir.value == INVALID_HANDLE_VALUE) { dir.value = nullptr; return false; }
    BY_HANDLE_FILE_INFORMATION info{};
    if (!pinnedFile(dir.value, cwd, info) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) return false;
    return launch(os, executable, cwd, {argv + 5, argv + argc}, nullptr, true, 0, code, timedOut, failure);
  }
  if (mode != L"--restricted-node" || argc < 7) return failure.fail("arguments");
  const std::wstring source = argv[2], relative = argv[3], stage = argv[4], node = argv[5], port = argv[6];
  if (!safeLocalPath(source) || !safeLocalPath(stage) || !safeLocalPath(node) || relative.empty() ||
      relative.find_first_of(L"\\:") != std::wstring::npos || relative.back() == L'/' ||
      port.empty() || port.size() > 5 || port.find_first_not_of(L"0123456789") != std::wstring::npos ||
      std::stoul(port) == 0 || std::stoul(port) > 65535) return failure.fail("arguments");
  const auto parent = stage.substr(0, stage.find_last_of(L'\\'));
  Handle outer;
  outer.value = CreateFileW(parent.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
    OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (outer.value == INVALID_HANDLE_VALUE) { outer.value = nullptr; return failure.system("stage-parent-open"); }
  BY_HANDLE_FILE_INFORMATION outerInfo{};
  if (!pinnedFile(outer.value, parent, outerInfo) || !(outerInfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY))
    return failure.fail("stage-parent-pin");
  if (!privateAcl(outer.value, "stage-parent-acl", failure)) return false;
  if (!launcherEnvironment(os, parent, failure)) return false;
  std::wstring cwdSuffix;
  if (relative != L".") {
    for (size_t start = 0; start < relative.size();) {
      const auto end = relative.find(L'/', start);
      const auto part = relative.substr(start, end == std::wstring::npos ? end : end - start);
      if (part == L"." || part == L".." || skipName(part)) return failure.fail("arguments");
      cwdSuffix += L"\\" + part;
      if (end == std::wstring::npos) break;
      start = end + 1;
    }
  }
  GUID id{};
  wchar_t guid[40]{};
  const auto generated = CoCreateGuid(&id);
  if (FAILED(generated)) return failure.com("profile-id", generated);
  if (!StringFromGUID2(id, guid, 40)) return failure.fail("profile-id");
  Container container{L"Vain.Run." + std::wstring(guid + 1, 36)};
  if (!ConvertStringSidToSidW(L"S-1-15-3-1", &container.capabilitySid))
    return failure.system("profile-sid");
  SID_AND_ATTRIBUTES capability{container.capabilitySid, SE_GROUP_ENABLED};
  const auto created = CreateAppContainerProfile(container.name.c_str(), L"Vain restricted run", L"Vain disposable sandbox",
    &capability, 1, &container.sid);
  if (FAILED(created)) { container.sid = nullptr; return failure.com("profile-create", created); }
  if (!container.sid || !IsValidSid(container.sid)) return failure.fail("profile-sid");
  // New staging directory only. Never set an ACL on source, the host Node, or an ancestor.
  if (!createPrivateDirectory(stage, failure, container.sid)) return false;
  Stage staged{stage};
  Handle directory;
  directory.value = CreateFileW(stage.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
    nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (directory.value == INVALID_HANDLE_VALUE) { directory.value = nullptr; return failure.system("stage-open"); }
  DWORD flags = 0;
  BY_HANDLE_FILE_INFORMATION details{};
  if (!pinnedFile(directory.value, stage, details) || !(details.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY))
    return failure.fail("stage-pin");
  wchar_t filesystem[MAX_PATH]{};
  if (!GetVolumeInformationByHandleW(directory.value, nullptr, 0, nullptr, nullptr, &flags, filesystem, MAX_PATH))
    return failure.system("stage-volume");
  if (!(flags & FILE_PERSISTENT_ACLS) || !samePath(filesystem, L"NTFS")) return failure.fail("stage-volume");
  if (!privateAcl(directory.value, "stage-acl", failure, container.sid)) return false;
  const auto snapshot = stage + L"\\workspace", runtime = stage + L"\\runtime", guest = stage + L"\\guest";
  const auto executable = runtime + L"\\node.exe";
  Snapshot copy{failure};
  if (!copy.walk(source, snapshot, 0)) return false;
  if (!CreateDirectoryW(runtime.c_str(), nullptr)) return failure.system("runtime-directory");
  if (!copy.copy(node, executable, true)) return false;
  if (!CreateDirectoryW(guest.c_str(), nullptr)) return failure.system("guest-directory");
  const auto cwd = snapshot + cwdSuffix;
  // Use only helper-created paths for the write probes. A repository-controlled
  // name, nonexistent file, sharing error, or arbitrary Node exception is not evidence.
  const auto probe = runtime + L"\\probe.txt";
  const auto probeOutput = runtime + L"\\probe-output.txt";
  {
    Handle file;
    file.value = CreateFileW(probe.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file.value == INVALID_HANDLE_VALUE) { file.value = nullptr; return failure.system("probe-file-create"); }
    constexpr char data[] = "vain-probe";
    constexpr auto length = static_cast<DWORD>(sizeof(data) - 1);
    DWORD written = 0;
    if (!WriteFile(file.value, data, length, &written, nullptr)) return failure.system("probe-file-write");
    if (written != length) return failure.fail("probe-file-write");
  }
  // Run the staged runtime under the same policy before any requested argv.
  const std::vector<std::wstring> check{L"-e",
    L"const [source,probe,absent,port,guest]=process.argv.slice(1);"
    L"if(process.argv.length!==6||!source||!probe||!absent||!guest||!(+port>0&&+port<65536))process.exit(40);"
    L"for(const key of ['APPDATA','LOCALAPPDATA','TEMP','TMP','USERPROFILE'])if(process.env[key]!==guest)process.exit(52);"
    L"const fs=require('node:fs');"
    L"const denied=e=>e?.code==='EACCES'||e?.code==='EPERM';"
    L"function mustDeny(fn,code){try{fn()}catch(e){if(denied(e))return;process.exit(code+1)}process.exit(code)}"
    L"try{fs.readdirSync('.')}catch{process.exit(41)}"
    L"try{if(fs.readFileSync(probe,'utf8')!=='vain-probe')process.exit(42)}catch{process.exit(42)}"
    L"mustDeny(()=>fs.readdirSync(source),43);mustDeny(()=>fs.openSync(probe,'r+'),45);"
    L"mustDeny(()=>fs.openSync(absent,'wx'),47);"
    L"mustDeny(()=>fs.openSync(require('node:path').join(guest,'probe-create'),'wx'),53);"
    L"try{const s=require('node:net').createConnection({host:'127.0.0.1',port:Number(port)});"
    L"s.once('connect',()=>process.exit(49));s.once('error',e=>process.exit(denied(e)?0:50));}"
    L"catch{process.exit(50)}setTimeout(()=>process.exit(51),2000);",
    L"--", source, probe, runtime + L"\\probe-create", port, guest};
  DWORD checked = 1;
  bool probeTimedOut = false;
  if (!launch(os, executable, cwd, check, &container, false, 3500, checked, probeTimedOut, failure, guest, probeOutput)) return false;
  if (probeTimedOut) return failure.fail("probe-timeout");
  constexpr const char* probeStages[] = {
    "probe-arguments", "probe-cwd-read", "probe-file-read", "probe-source-allowed", "probe-source-unverified",
    "probe-write-allowed", "probe-write-unverified", "probe-create-allowed", "probe-create-unverified",
    "probe-loopback-allowed", "probe-loopback-unverified", "probe-loopback-timeout", "probe-environment",
    "probe-guest-create-allowed", "probe-guest-create-unverified",
  };
  // Map known Windows loader statuses only. Never use a raw probe exit value as a stage
  // name; it is only appended to the status code for diagnostics.
  switch (checked) {
    case 0xC000007Bu: return failure.fail("probe-runtime-loader", ERROR_BAD_EXE_FORMAT);
    case 0xC0000135u: return failure.fail("probe-runtime-loader", ERROR_MOD_NOT_FOUND);
    case 0xC0000139u: return failure.fail("probe-runtime-loader", ERROR_PROC_NOT_FOUND);
    case 0xC0000142u: return failure.fail("probe-runtime-loader", ERROR_DLL_INIT_FAILED);
  }
  if (checked != 0) {
    captureProbeOutput(probeOutput, failure);
    return failure.fail(checked >= 40 && checked < 40 + std::size(probeStages)
      ? probeStages[checked - 40] : "probe-runtime-exit", checked);
  }
  const bool finished = launch(os, executable, cwd, {argv + 7, argv + argc}, &container, true, restrictedExecutionMs,
    code, timedOut, failure, guest);
  CloseHandle(directory.value);
  directory.value = nullptr;
  return finished && (staged.remove() || failure.fail("stage-cleanup"));
}
}

int wmain(int argc, wchar_t** argv) {
  Failure failure;
  if (argc == 3 && std::wstring(argv[1]) == L"--state-check") return privateState(argv[2], failure) ? 0 : 2;
  if (argc == 3 && std::wstring(argv[1]) == L"--state-file") return createPrivateFile(argv[2], failure);
  if (argc == 3 && std::wstring(argv[1]) == L"--stage-parent") {
    if (createPrivateDirectory(argv[2], failure) && privateState(argv[2], failure)) return 0;
    writeStatus(GetStdHandle(STD_OUTPUT_HANDLE), failure.status());
    return 2;
  }
  if (argc == 4 && std::wstring(argv[1]) == L"--replace-file") return replaceWorkspaceFile(argv[2], argv[3]) ? 0 : 2;
  DWORD code = 0;
  bool timedOut = false;
  try {
    if (!hostAlive()) failure.system("watchdog");
    else if (run(argc, argv, code, timedOut, failure))
      return report(timedOut ? "timeout\n" : "exit:" + std::to_string(code) + "\n") ? 0 : 2;
  } catch (...) { failure.fail("runner-exception"); }
  if (argc > 1 && std::wstring(argv[1]) == L"--restricted-node") report(failure.status());
  return 2;
}
