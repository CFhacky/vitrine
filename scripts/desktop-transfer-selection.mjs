// Host only. Keep both picker paths absolute across the Electron cwd change.
// Resolving a symlink once would let a disconnected picker silently keep
// copying from its former target, even when the catalog binding is valid.
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
import { checkCatalogPin, pinCatalog } from "../src/desktop/local-library.ts";

function pinInput(input) {
  const root = realpathSync.native(input);
  const info = lstatSync(root, { bigint: true });
  if (!info.isDirectory()) throw Error("Input folder unavailable.");
  return { root, dev: info.dev, ino: info.ino };
}

// Preserve ".." until the filesystem has followed any preceding symlink.
// path.resolve and path.join would select a different sibling before lookup.
function absoluteChoice(path) {
  return isAbsolute(path) ? path : process.cwd() + sep + path;
}

export function transferSelection(source, catalog) {
  const input = absoluteChoice(source);
  const directory = absoluteChoice(catalog);
  return { input, directory, sourcePin: pinInput(input), pin: pinCatalog(directory) };
}

export function checkTransferSelection({ input, directory, sourcePin, pin }) {
  const current = pinInput(input);
  if (
    current.root !== sourcePin.root ||
    current.dev !== sourcePin.dev ||
    current.ino !== sourcePin.ino
  )
    throw Error("Input folder changed.");
  checkCatalogPin(directory, pin);
}
