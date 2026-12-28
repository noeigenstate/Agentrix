// A file name with its line, column or range (README.md:10, README.md:1:2-2:3, c++.cpp:1) reads like a URL scheme; it is a file, never an
// executable protocol: javascript:, data: and the like stay refused. electron/terminal-links.cjs is the same rule, written alike.
export const FILE_POSITION = /^(?!(?:javascript|vbscript|data|blob|about|file):)[\w.+-]+:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/i;
