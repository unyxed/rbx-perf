export type HostPlatform = NodeJS.Platform;

export type DependencyTool = "adb" | "scrcpy" | "ffmpeg" | "udev";

export function getInstallHint(tool: DependencyTool, platform: HostPlatform = process.platform): string {
  switch (platform) {
    case "darwin":
      switch (tool) {
        case "adb":
          return "brew install android-platform-tools";
        case "scrcpy":
          return "brew install scrcpy";
        case "ffmpeg":
          return "brew install ffmpeg";
        case "udev":
          return "Replug the USB cable and confirm USB debugging is authorized on the device.";
      }
    case "win32":
      switch (tool) {
        case "adb":
          return "winget install Google.PlatformTools (or: scoop install adb)";
        case "scrcpy":
          return "winget install Genymobile.scrcpy (or: scoop install scrcpy)";
        case "ffmpeg":
          return "winget install Gyan.FFmpeg (or: scoop install ffmpeg)";
        case "udev":
          return "Install the OEM USB driver / Google USB driver and authorize debugging on the phone.";
      }
    default:
      switch (tool) {
        case "adb":
          return "Install android-tools / android-platform-tools (Arch: sudo pacman -S android-tools · Ubuntu/Debian: sudo apt install adb · Fedora: sudo dnf install android-tools)";
        case "scrcpy":
          return "Install scrcpy (Arch: sudo pacman -S scrcpy · Ubuntu/Debian: sudo apt install scrcpy · Fedora: sudo dnf install scrcpy)";
        case "ffmpeg":
          return "Install ffmpeg (Arch: sudo pacman -S ffmpeg · Ubuntu/Debian: sudo apt install ffmpeg · Fedora: sudo dnf install ffmpeg)";
        case "udev":
          return "Add Android udev rules or install android-udev, then run: adb kill-server && adb start-server";
      }
  }
}
