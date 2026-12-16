const MOD = '(?:Command|Cmd|Control|Ctrl|CommandOrControl|CmdOrCtrl|Alt|Option|AltGr|Shift|Super|Meta)';
const ACCEL = new RegExp(`^(?:${MOD}\\+)+(?!${MOD}$)[^+\\s]{1,12}$`, 'i');

/** Electron accelerator like "Control+Alt+`": one or more modifiers, then one key that isn't a modifier. */
export function isAccelerator(k: string): boolean {
  return k.length <= 60 && ACCEL.test(k);
}
