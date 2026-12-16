# Third-party notices

## Ghostty

Some of Baton's terminal behavior follows Ghostty (https://github.com/ghostty-org/ghostty).
No Ghostty source is copied into Baton: Ghostty is written in Zig, and the parts below were
rewritten in TypeScript from how Ghostty does them, keeping its numbers where they fit.

- PTY output: small reads go out at once, bigger ones are batched (Ghostty `src/termio/Exec.zig`).
- Resize coalescing: only the newest size is applied, 25 ms apart (Ghostty `src/termio/Thread.zig`).
- GPU rendering only for tabs that were shown recently (Ghostty frees GPU resources for hidden surfaces).
- Clipboard over OSC 52: writes allowed, reads refused (Ghostty's `clipboard-read` / `clipboard-write`).
- OSC 9;4 progress shown on the tab and the taskbar (Ghostty `src/terminal/osc/parsers/osc9.zig`).
- Font zoom keys and a global show/hide hotkey (Ghostty's font size actions and quick terminal).
- Split panes: the split tree (focus by direction, equalize, resize, zoom) is a TypeScript port of Ghostty `src/datastruct/split_tree.zig`, in `src/core/splits.ts`.

Ghostty's license:

```
MIT License

Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## xterm.js and its addons

Baton bundles @xterm/xterm and the fit, search, web-links, webgl and unicode11 addons, all under this license:

```
Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com)
Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```
