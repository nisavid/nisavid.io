/**
 * This file is based on the upstream transformer code from
 * https://github.com/ChristophP/parcel-transformer-elm-svg-modules/raw/main/src/ElmSvgModulesTransformer.js
 *
 * Original Author: Christoph “Deedo” Pölt
 *
 * This local version addresses an issue in `svg2elm` whereby each SVG comment
 * is transcribed as a blank Elm list item (more precisely, an Elm comment
 * followed by a comma) in the generated Elm modules, which results in invalid
 * Elm code.
 *
 * Changes:
 *
 *  1. Added a function to strip the commas following comments.
 *
 *  2. Applied the comment-following-comma-stripping function to the generated
 *     module code.
 *
 *  3. Used glob's promise API, and sorted its results, in place of
 *     `promisify(glob)`.  glob 9 and later return a promise, and glob 10 and
 *     later export an object, not a function.  glob 9 and later never sort
 *     their results.
 *
 *  4. Warned, and left the generated module alone, when a pattern matches no
 *     SVGs.  glob 8 rejected when it could not read a directory, and wrote an
 *     empty module when a directory was missing.  glob 9 and later resolve to
 *     an empty list in both cases, which would silently overwrite a good
 *     module with an empty one.
 *
 *  5. Failed the build, reporting every module that could not be generated, in
 *     place of discarding the errors.  The SVGs are watched before the module
 *     is generated, so that correcting one rebuilds.
 *
 * TODO: Fix the bug upstream in `svg2elm` and remove this local version.
 *
 * TODO: Alternatively or additionally, reimplement this transformer to adhere
 * to the intended design of Parcel transformers.  Presently, it's applied
 * to `*.elm` assets, but all it does with them is to invalidate them
 * in the build cache whenever the generated Elm SVG modules get updated;
 * the actual transformation—from SVG images to Elm modules—is performed
 * as a side effect, and the generated Elm modules apparently do not get
 * put through the transformer pipeline.  Instead, this transformer should
 * be implemented so as to apply to `*.svg` assets and transform them to the
 * corresponding `*.elm` files—just as any normal transformer plugin would—
 * and apply the cache invalidation for non-generated Elm modules
 * as a side effect.
 */

const { default: ThrowableDiagnostic, md } = require("@parcel/diagnostic");
const { Transformer } = require("@parcel/plugin");

const { generateModule } = require("svg2elm");
const { glob } = require("glob");
const fs = require("fs").promises;
const path = require("path");

/**
 * Find the files that match a glob pattern, in a stable order.
 *
 * glob 8 sorted its results by default, but glob 9 and later return them in
 * the order that the file system walk finds them, which can vary between
 * runs. Sorting here with the comparison that glob 8 used keeps the generated
 * Elm modules the same from build to build.
 * @param {string} pattern - Glob pattern to match.
 * @returns {Promise<string[]>} Matching paths, sorted.
 */
const globSorted = async (pattern) =>
  (await glob(pattern)).sort((a, b) => a.localeCompare(b, "en"));

/**
 * Remove list separators emitted after SVG comments in generated Elm code.
 * @param {string} code - Generated Elm module source.
 * @returns {string} Elm source without separators following comments.
 */
function stripCommentFollowingCommas(code) {
  return code.replace(/(\{-.*?-}),/gs, "$1");
}

module.exports = new Transformer({
  async loadConfig({ config }) {
    const { contents } = await config.getConfig(["package.json"]);

    return contents.elmSvgModules;
  },
  async transform({ asset, config, logger }) {
    // Resolves to whether the module was generated.
    const generate = async ({
      inputSvgs,
      outputModuleName,
      outputModuleDir,
    }) => {
      const elmModulePath = outputModuleName
        .replaceAll(".", path.sep)
        .concat(".elm");
      const resolvedModulePath = path.join(outputModuleDir, elmModulePath);
      await fs.mkdir(path.dirname(resolvedModulePath), { recursive: true });

      logger.info({
        message: `Writing module to: ${resolvedModulePath} for ${inputSvgs}`,
      });

      // Watch before reading or generating, so that a failure can be fixed
      // without restarting `parcel watch`.
      asset.invalidateOnFileCreate({ glob: inputSvgs });

      // glob for svgs
      const filePaths = await globSorted(inputSvgs);

      // Keep an existing module as it is when nothing matched.
      if (filePaths.length === 0) {
        logger.warn({
          message: `No SVGs match ${inputSvgs}; not writing ${outputModuleName} to ${resolvedModulePath}, so an existing module stays as it is`,
        });
        return false;
      }

      filePaths.forEach((filePath) => {
        asset.invalidateOnFileChange(filePath);
      });

      logger.verbose({ message: `Found SVGs ${filePaths.join(", ")}` });

      // generate module code
      const moduleCode = await generateModule(outputModuleName, filePaths);

      // Strip commas following comments from the generated module code
      const cleanedModuleCode = stripCommentFollowingCommas(moduleCode);

      // write generated Elm module to disk
      const finalCode = `-- THIS MODULE IS GENERATED. DON'T EDIT BY HAND.\n\n${cleanedModuleCode}`;

      const content = await fs
        .readFile(resolvedModulePath, "utf-8")
        .catch(() => "");

      // only write module if code is new or has changed
      if (content === "" || content !== finalCode) {
        await fs.writeFile(resolvedModulePath, finalCode);
      }

      return true;
    };

    const modules = config.map((module) => ({
      outputModuleName: "Icons",
      outputModuleDir: "src",
      ...module,
    }));

    // Let every module finish, so that each failure gets reported.
    const results = await Promise.allSettled(modules.map(generate));

    const failures = results.flatMap(({ status, reason }, index) => {
      if (status === "fulfilled") {
        return [];
      }
      const { inputSvgs, outputModuleName } = modules[index];
      // svg2elm rejects with a string, not an Error, when it cannot parse an SVG.
      return [
        {
          message: md`Failed to generate ${outputModuleName} from ${inputSvgs}: ${reason?.message ?? reason}`,
          stack: reason?.stack,
        },
      ];
    });
    if (failures.length > 0) {
      throw new ThrowableDiagnostic({ diagnostic: failures });
    }

    const generated = results.filter(({ value }) => value).length;
    logger.info({ message: md`Generated ${generated} module(s)` });

    // Return the asset
    return [asset];
  },
});
