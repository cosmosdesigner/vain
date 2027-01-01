#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

static std::wstring quote(const std::wstring& arg) {
  std::wstring result = L"\"";
  size_t slashes = 0;
  for (const auto c : arg) {
    if (c == L'\\') { ++slashes; continue; }
    result.append(c == L'"' ? 2 * slashes + 1 : slashes, L'\\');
    slashes = 0;
    result += c;
  }
  result.append(2 * slashes, L'\\');
  return result + L"\"";
}

int wmain(int argc, wchar_t** argv) {
  if (argc != 5) return 2; // node.exe, installed CLI, workspace, private state
  HANDLE consoleIn, input, output, consoleOut;
  if (!CreatePipe(&consoleIn, &input, nullptr, 0) || !CreatePipe(&output, &consoleOut, nullptr, 0)) return 3;
  HPCON console = nullptr;
  if (FAILED(CreatePseudoConsole({120, 35}, consoleIn, consoleOut, 0, &console))) return 3;
  CloseHandle(consoleIn);
  CloseHandle(consoleOut);
  SIZE_T size = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
  std::vector<BYTE> storage(size);
  auto attrs = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
  if (!size || !InitializeProcThreadAttributeList(attrs, 1, 0, &size) ||
      !UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, console, sizeof(console), nullptr, nullptr))
    return 3;
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.lpAttributeList = attrs;
  PROCESS_INFORMATION child{};
  auto command = quote(argv[1]) + L" " + quote(argv[2]) + L" --profile work --state-dir " + quote(argv[4]);
  const bool launched = CreateProcessW(argv[1], command.data(), nullptr, nullptr, FALSE, EXTENDED_STARTUPINFO_PRESENT,
    nullptr, argv[3], &startup.StartupInfo, &child);
  DeleteProcThreadAttributeList(attrs);
  if (!launched) return 3;
  CloseHandle(child.hThread);
  std::string text;
  std::mutex lock;
  std::thread reader([&] {
    char buffer[2048];
    DWORD read = 0;
    while (ReadFile(output, buffer, sizeof(buffer), &read, nullptr) && read) {
      std::scoped_lock guard(lock);
      if (text.size() < 1024 * 1024) text.append(buffer, read);
    }
  });
  const auto waitFor = [&](const char* value) {
    for (int i = 0; i < 160; ++i) {
      {
        std::scoped_lock guard(lock);
        if (text.find(value) != std::string::npos) return true;
      }
      if (WaitForSingleObject(child.hProcess, 50) != WAIT_TIMEOUT) break;
    }
    return false;
  };
  const auto send = [&](const char* value) {
    const auto length = static_cast<DWORD>(std::strlen(value));
    DWORD written = 0;
    return WriteFile(input, value, length, &written, nullptr) && written == length;
  };
  DWORD code = 1;
  const bool help = waitFor("/addons") && send("/help\r") && waitFor("Keys and commands");
  if (help && send("\x1b")) {
    Sleep(300);
    if (send("/quit\r") && WaitForSingleObject(child.hProcess, 8000) == WAIT_OBJECT_0)
      GetExitCodeProcess(child.hProcess, &code);
  }
  if (code) TerminateProcess(child.hProcess, 1);
  CloseHandle(input);
  ClosePseudoConsole(console);
  reader.join();
  CloseHandle(output);
  CloseHandle(child.hProcess);
  if (!help || code) std::fprintf(stderr, "ConPTY interaction failed: %s\n", text.c_str());
  return help && !code ? 0 : 1;
}
