import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Refuse a built site that holds something Hosting should not publish.
 * A symbolic link is refused anywhere, because the upload follows it, even out
 * of the folder. A hidden file or folder is refused too, except the folder
 * `.well-known` at the top of the site.
 * @param {string} dist - The build output directory.
 */
export function checkHostingDir(dist) {
  if (!lstatSync(dist).isDirectory()) {
    throw new Error(`The built site is not a folder: ${JSON.stringify(dist)}`);
  }
  const visit = (folder) => {
    for (const entry of readdirSync(join(dist, folder), {
      withFileTypes: true,
    })) {
      const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
      // Quoted, so that a name with a line break cannot forge a log command.
      const named = JSON.stringify(path);
      if (entry.isSymbolicLink()) {
        throw new Error(`The built site holds a symbolic link: ${named}`);
      }
      if (
        entry.name.startsWith(".") &&
        !(path === ".well-known" && entry.isDirectory())
      ) {
        throw new Error(`The built site holds a hidden path: ${named}`);
      }
      if (entry.isDirectory()) visit(path);
    }
  };
  visit("");
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  checkHostingDir(fileURLToPath(new URL("../../dist", import.meta.url)));
}
