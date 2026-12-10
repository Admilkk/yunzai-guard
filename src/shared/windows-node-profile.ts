export const windowsNodeProfiles = Object.freeze({
  x64: Object.freeze({
    version: "24.22.1",
    sha256: "d702daa815eabbff763c7d3808e235cf031cf2ca70211b56847bc72f51e240e5",
    url: "https://nodejs.org/dist/v24.22.1/win-x64/node.exe",
  }),
  arm64: Object.freeze({
    version: "24.22.1",
    sha256: "8bea91dc437fe01e7d92ef0efc6c9eaf654369aaba9b2d3e9841552ea7b95a00",
    url: "https://nodejs.org/dist/v24.22.1/win-arm64/node.exe",
  }),
})

export type WindowsNodeArch = keyof typeof windowsNodeProfiles

export function isWindowsNodeArch(arch: string): arch is WindowsNodeArch {
  return arch === "x64" || arch === "arm64"
}
