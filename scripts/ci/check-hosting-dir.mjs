import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Refuse a built site that holds something Hosting should not publish.
 * A symbolic link is refused anywhere, because the upload follows it, even out
 * of the folder. A hidden file or folder is refused too, except the folder
 * `.well-known` at the top of the site. So is anything that is neither a file
 * nor a folder.
 * This guards against accidents, not against hostile code in the build.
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
      else if (!entry.isFile()) {
        throw new Error(
          `The built site holds something that is not a file or folder: ${named}`,
        );
      }
    }
  };
  visit("");
}

/**
 * Refuse to stand for a Hosting deploy that publishes another folder.
 * firebase-tools gives a hook the folder it will publish as RESOURCE_DIR.
 * @param {string} dist - The folder that is checked.
 * @param {string | undefined} published - RESOURCE_DIR, unset outside a hook.
 */
export function checkPublishedDir(dist, published) {
  if (published && realpathSync(published) !== realpathSync(dist)) {
    throw new Error(
      `Hosting would publish another folder: ${JSON.stringify(published)}`,
    );
  }
}

// Real paths, so that running this through a link still checks the site.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const dist = fileURLToPath(new URL("../../dist", import.meta.url));
  checkHostingDir(dist);
  checkPublishedDir(dist, process.env.RESOURCE_DIR);
}
