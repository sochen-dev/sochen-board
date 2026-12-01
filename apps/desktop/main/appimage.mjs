/**
 * The AppImage file this copy runs from, or null.
 *
 * The AppImage runtime sets APPIMAGE (the file) and APPDIR (where it is
 * mounted). Both are inherited by programs started from inside another
 * AppImage, such as an editor or terminal shipped that way, so a .deb or
 * .rpm copy launched from there would see them too. Only when this
 * executable sits inside APPDIR is APPIMAGE this copy's own file.
 */
import { isAbsolute, relative, sep } from "node:path";

export function ownAppImage({ env = process.env, execPath = process.execPath } = {}) {
  const image = env.APPIMAGE;
  const dir = env.APPDIR;
  if (!image || !dir || !isAbsolute(image) || !isAbsolute(dir)) return null;
  const inside = relative(dir, execPath);
  if (!inside || inside.startsWith("..") || isAbsolute(inside) || inside.split(sep)[0] === "..") return null;
  return image;
}
