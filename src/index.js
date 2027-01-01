import { Command, Option, InvalidArgumentError } from "commander";
import chalk from "chalk";
import fs from "fs";
import { resolve } from "import-meta-resolve";
import os from "node:os";
import path from "path";
import pLimit from "p-limit";
import puppeteer from "puppeteer";
import url from "url";
import { promisify, stripVTControlCharacters } from "node:util";
import { version } from "./version.js";
import { Interceptor } from "./puppeteerIntercept.js";

// __dirname is not available in ESM modules by default
const __dirname = url.fileURLToPath(new url.URL(".", import.meta.url));

const mermaidESMPath = url.fileURLToPath(
  resolve("@mermaid-js/mermaid-max/dist/mermaid-max.esm.mjs", import.meta.url),
);
const browserUtilsPath = url.fileURLToPath(
  resolve("./browser/fontEmbedder.js", import.meta.url),
);

const fontAwesomeIconPacks = Object.fromEntries(
  Object.entries({
    fa: "solid",
    fas: "solid",
    fab: "brands",
    far: "regular",
  }).map(([name, style]) => [
    name,
    new URL(resolve(`@iconify-json/fa7-${style}/icons.json`, import.meta.url)),
  ]),
);

/**
 * Prints an error to stderr, then closes with exit code 1
 *
 * @param {string} message - The message to print to `stderr`.
 * @returns {never} Quits Node.JS, so never returns.
 */
const error = (message) => {
  console.error(chalk.red(`\n${message}\n`));
  process.exit(1);
};

/**
 * Checks if the given file exists.
 *
 * @param {string} file - The file to check.
 * @returns {never | void} If the file doesn't exist, closes Node.JS with
 * exit code 1.
 */
const checkConfigFile = (file) => {
  if (!fs.existsSync(file)) {
    error(`Configuration file "${file}" doesn't exist`);
  }
};

/**
 * Gets the data in the given file.
 *
 * @param {string | undefined} inputFile - The file to read.
 * If `undefined`, reads from `stdin` instead.
 * @returns {Promise<string>} The contents of `inputFile` parsed as `utf8`.
 */
async function getInputData(inputFile) {
  // if an input file has been specified using '-i', it takes precedence over
  // piping from stdin
  if (typeof inputFile !== "undefined") {
    return await fs.promises.readFile(inputFile, "utf-8");
  }

  return await new Promise((resolve, reject) => {
    let data = "";
    process.stdin.on("readable", function () {
      const chunk = process.stdin.read();

      if (chunk !== null) {
        data += chunk;
      }
    });

    process.stdin.on("error", function (err) {
      reject(err);
    });

    process.stdin.on("end", function () {
      resolve(data);
    });
  });
}

/**
 * Commander parser that converts a string to an integer.
 *
 * @param {string} value - The value from commander.
 * @param {*} _unused - Unused.
 * @returns {number} The value parsed as a number.
 * @throws {InvalidArgumentError} If the arg is not valid.
 * @see https://github.com/tj/commander.js/wiki/Class:-Option#argparserfn
 */
function parseCommanderInt(value, _unused) {
  const parsedValue = parseInt(value, 10);
  if (isNaN(parsedValue) || parsedValue < 1) {
    throw new InvalidArgumentError("Not a positive integer.");
  }
  return parsedValue;
}

/**
 * Commander parser that converts a string to a float.
 *
 * @param {string} value - The value from commander.
 * @param {*} _unused - Unused.
 * @returns {number} The value parsed as a number.
 * @see https://github.com/tj/commander.js/wiki/Class:-Option#argparserfn
 */
function parseCommanderFloat(value, _unused) {
  const parsedValue = parseFloat(value);
  if (isNaN(parsedValue) || parsedValue <= 0) {
    throw new InvalidArgumentError("Not a positive number.");
  }
  return parsedValue;
}

/**
 * @param {boolean} quiet - Controls log level.
 * @returns {Record<'info' | 'warn', (message: string) => void>}
 */
function logger(quiet = false) {
  return quiet
    ? {
        info: () => {},
        warn: () => {},
      }
    : {
        info: (message) => console.log(stripVTControlCharacters(message)),
        warn: (message) =>
          console.warn(chalk.yellow(stripVTControlCharacters(message))),
      };
}

/**
 * @param {string} prefix - The prefix to prepend to each warning message.
 * @param {import("@mermaid-js/mermaid-max").Warning[]} warnings - The list of warnings to stringify.
 * @return {string} The stringified warnings.
 */
function stringifyWarnings(prefix, warnings) {
  return warnings
    .map((w) => `${prefix}: warning ${w.code}: ${w.message}`)
    .join("\n");
}

/**
 * List of themes.
 *
 * @see https://mermaid.js.org/config/schema-docs/config.html#theme
 * @satisfies{Array<import('@mermaid-js/mermaid-max').MermaidConfig['theme']>}
 */
const themes = [
  "base",
  "dark",
  "default",
  "forest",
  "neutral",
  "neo",
  "neo-dark",
  "redux",
  "redux-dark",
  "redux-color",
  "redux-dark-color",
  "classic",
  "classic-dark",
  "auto",
  "null",
];

async function cli() {
  const commander = new Command()
    .version(version)
    .description("Render a mermaid diagram definition into various formats")
    .addOption(
      new Option("-t, --theme <theme>", "Theme of the chart")
        .choices(themes)
        .default(undefined, "Mermaid default (depends on diagram type)"),
    )
    .addOption(
      new Option(
        "--size <size>",
        [
          "Size of the diagram.",
          "This will attempt to create a PNG with a maximum height or width equal to the given size.",
          "For `.svg`s, this will set the `max-width` attribute.",
          "For `.pdf`s, this is in CSS px, which is 1/96 of an inch.",
        ].join("\n"),
      ).argParser(parseCommanderInt),
    )
    .option(
      "-i, --input <input>",
      "Input mermaid file. Files ending in .md will be treated as Markdown and all charts (e.g. ```mermaid (...)``` or :::mermaid (...):::) will be extracted and generated. Use `-` to read from stdin.",
    )
    .addOption(
      new Option(
        "-o, --output <output>",
        'Output file. It should be either md, svg, png, pdf or use `-` to output to stdout. Optional. Default: input + ".svg"',
      ).argParser((value) => {
        if (value === "-") {
          return /** @type {const} */ ("/dev/stdout");
        }
        if (/\.(?:svg|png|pdf|md|markdown)$/.test(value)) {
          return /** @type {`${string}.${"svg" | "png" | "pdf" | "md" | "markdown"}`} */ (
            value
          );
        }
        throw new InvalidArgumentError(
          "Output file must be either md, svg, png, or pdf.",
        );
      }),
    )
    .option(
      "-a, --artefacts <artefacts>",
      "Output artefacts path. Only used with Markdown input file. Optional. Default: output directory",
    )
    .addOption(
      new Option(
        "-j, --jobs <jobs>",
        "Number of parallel jobs to run when rendering multiple diagrams. Defaults to half the available CPUs.",
      )
        .argParser(parseCommanderInt)
        .default(Math.floor(os.availableParallelism() / 2) || 1),
    )
    .addOption(
      new Option(
        "-e, --outputFormat <format>",
        "Output format for the generated image.",
      )
        .choices(["svg", "png", "pdf"])
        .default(undefined, "Loaded from the output file extension"),
    )
    .addOption(
      new Option(
        "-b, --backgroundColor <backgroundColor>",
        "Background color for pngs/svgs (not pdfs). Example: transparent, red, '#F0F0F0'.",
      ).default("white"),
    )
    .option(
      "-c, --configFile <configFile>",
      "JSON configuration file for mermaid.",
    )
    .option(
      "-I, --svgId <svgId>",
      "The id attribute for the SVG element to be rendered.",
    )
    .addOption(
      new Option("-s, --scale <scale>", "Puppeteer scale factor")
        .argParser(parseCommanderFloat)
        .default(1),
    )
    .option(
      "--no-font-embed",
      "Disable embedding fonts into the SVG. This cuts down on SVG size, but would result in missing fonts if they are not available on the system.",
    )
    .addOption(
      new Option(
        "--pdf-paper-format <format>",
        "If set, output a PDF with the given paper size, instead of fitting the diagram.",
      ).choices([
        "Letter",
        "Legal",
        "Tabloid",
        "Ledger",
        "A0",
        "A1",
        "A2",
        "A3",
        "A4",
        "A5",
        "A6",
      ]),
    )
    .option("-q, --quiet", "Suppress log output")
    .option(
      "-p --puppeteerConfigFile <puppeteerConfigFile>",
      "JSON configuration file for puppeteer.",
    )
    .addOption(
      new Option(
        "--iconPacks <icon-packages...>",
        [
          "Installed icon packs to use, e.g. @iconify-json/logos.",
          "These should be Iconify NPM packages that expose a icons.json file, see https://iconify.design/docs/icons/json.html.",
          "They can be installed via `npm install <icon-package-name>`.",
        ].join("\n"),
      ).argParser(
        /**
         * @param {string} val - The value passed to the argument parser.
         * @param {Record<string, URL>} previous - The previous parsed value.
         */
        (val, previous = {}) => {
          const iconPackModuleSpecifier = `${val}/icons.json`;
          let iconPackUrl;
          try {
            iconPackUrl = new URL(import.meta.resolve(iconPackModuleSpecifier));
          } catch {
            throw new InvalidArgumentError(
              `Could not find icon pack ${JSON.stringify(iconPackModuleSpecifier)}. Have you installed them with 'npm install ${val}'?`,
            );
          }
          let iconPackContents;
          try {
            iconPackContents = fs.readFileSync(iconPackUrl, "utf-8");
          } catch {
            throw new InvalidArgumentError(
              `Failed to read icon pack JSON from ${JSON.stringify(iconPackUrl)}.`,
            );
          }
          /** @type {unknown} */
          let iconPackJSON;
          try {
            iconPackJSON = JSON.parse(iconPackContents);
          } catch {
            throw new InvalidArgumentError(
              `Failed to parse icon pack JSON from ${JSON.stringify(iconPackModuleSpecifier)}.`,
            );
          }
          if (
            !iconPackJSON ||
            typeof iconPackJSON !== "object" ||
            !("prefix" in iconPackJSON) ||
            typeof iconPackJSON.prefix !== "string"
          ) {
            throw new InvalidArgumentError(
              `Invalid icon pack JSON from ${JSON.stringify(iconPackUrl)}. Missing or invalid "prefix" property.`,
            );
          }
          // Don't use the previous object directly to avoid prototype pollution
          return { ...previous, [iconPackJSON.prefix]: iconPackUrl };
        },
      ),
    )
    .addOption(
      new Option(
        "--iconPacksNamesAndUrls <prefix#iconsurl...>",
        [
          'Icon packs to use, e.g. azure#file:///tmp/icons.json where the name (prefix) of the icon pack is defined before the "#" and the url of the json definition after the "#".',
          "These should be Iconify json file formatted as IconifyJson, see https://iconify.design/docs/icons/json.html.",
          "These will be downloaded when needed.",
          "Use `file://` URIs to reference local files.",
        ].join("\n"),
      ).argParser(
        /**
         * @param {string} val - The value passed to the argument parser, in the format "prefix#iconsurl".
         * @param {Record<string, URL>} previous - The previous parsed value.
         */
        (val, previous = {}) => {
          const [iconName, ...iconPackHrefParts] = val.split("#");
          let iconPackUrl;
          try {
            iconPackUrl = new URL(iconPackHrefParts.join("#"));
          } catch {
            throw new InvalidArgumentError(
              "Failed to parse a valid URL. The format should be iconPackName#https://my-example-url.example",
            );
          }
          // Don't use the previous object directly to avoid prototype pollution
          return { ...previous, [iconName]: iconPackUrl };
        },
      ),
    )
    .parse(process.argv);

  const options = commander.opts();

  let {
    theme,
    size,
    input,
    output,
    outputFormat,
    backgroundColor,
    configFile,
    svgId,
    puppeteerConfigFile,
    scale,
    fontEmbed,
    pdfPaperFormat,
    quiet,
    iconPacks,
    iconPacksNamesAndUrls,
    artefacts,
    jobs,
  } = options;

  const { warn } = logger(quiet);

  // check input file
  if (!input) {
    warn(
      "No input file specified, reading from stdin. " +
        "If you want to specify an input file, please use `-i <input>.` " +
        "You can use `-i -` to read from stdin and to suppress this warning.",
    );
  } else if (input === "-") {
    // `--input -` means read from stdin, but suppress the above warning
    input = undefined;
  } else if (!fs.existsSync(input)) {
    error(`Input file "${input}" doesn't exist`);
  }

  // check output file
  if (!output) {
    // if an input file is defined, it should take precedence, otherwise, input is
    // coming from stdin and just name the file out.svg, if it hasn't been
    // specified with the '-o' option
    if (outputFormat) {
      output = input ? `${input}.${outputFormat}` : `out.${outputFormat}`;
    } else {
      output = input ? `${input}.svg` : "out.svg";
    }
  } else if (output === "/dev/stdout") {
    quiet = true;

    if (!outputFormat) {
      outputFormat = "svg";
      warn(
        "No output format specified, using svg. " +
          "If you want to specify an output format and suppress this warning, " +
          "please use `-e <format>.` ",
      );
    }
  }

  if (artefacts) {
    if (!input || !/\.(?:md|markdown)$/.test(input)) {
      error(
        "Artefacts [-a|--artefacts] path can only be used with Markdown input file",
      );
    }
    if (!fs.existsSync(artefacts)) {
      fs.mkdirSync(artefacts, { recursive: true });
    }
  }

  const outputDir = path.dirname(output);
  if (output !== "/dev/stdout" && !fs.existsSync(outputDir)) {
    error(`Output directory "${outputDir}/" doesn't exist`);
  }

  // check config files
  /** @type {import("@mermaid-js/mermaid-max").MaxInitializeConfig} */
  let mermaidConfig = {
    theme,
  };
  if (configFile) {
    checkConfigFile(configFile);
    mermaidConfig = Object.assign(
      mermaidConfig,
      JSON.parse(fs.readFileSync(configFile, "utf-8")),
    );
  }

  let puppeteerConfig = /** @type {import('puppeteer').LaunchOptions} */ ({
    /*
     * `headless: 'shell'` is not officially supported in Puppeteer v19, v20, v21,
     * but still works. In Puppeteer v22, it uses the `chrome-headless-shell` package,
     * which is much faster than the regular headless mode.
     */
    headless: "shell",
  });
  if (puppeteerConfigFile) {
    checkConfigFile(puppeteerConfigFile);
    puppeteerConfig = Object.assign(
      puppeteerConfig,
      JSON.parse(fs.readFileSync(puppeteerConfigFile, "utf-8")),
    );
  }

  await run(input, output, {
    puppeteerConfig,
    quiet,
    outputFormat,
    limiter: pLimit(jobs),
    parseMMDOptions: {
      mermaidConfig,
      backgroundColor,
      fontEmbed,
      pdfPaperFormat,
      size,
      viewport: {
        // Puppeteer has an 8px margin, so need to add those to get the correct size.
        width: size ? size + 16 : 0,
        height: size ? size + 16 : 0,
        deviceScaleFactor: scale,
      },
      svgId,
      iconPacks: {
        ...iconPacks,
        ...iconPacksNamesAndUrls,
      },
    },
    artefacts,
  });
}

/**
 * @typedef {Object} CustomFontCSS Config for adding custom font CSS.
 *
 * If used, these will be embedded into the `.svg` if `fontEmbed` is enabled.
 *
 * If using a `.css` file `npm`, use {@link import.meta.resolve} to find the
 * `file://` URI, then set `allowParentDirectoryLevel` to module root directory.
 *
 * @property {URL} cssUrl - URL to the custom font CSS file.
 * @property {number} [allowParentDirectoryLevel=0] - For `file://` URIs, the number of `../` relative imports to allow.
 */

/**
 * @typedef {Object} ParseMDDOptions Options to pass to {@link parseMMD}
 * @property {number} [size] - The desired size (max width or height, depending on aspect ratio) of the created PNG.
 * @property {import("puppeteer").Viewport} [viewport] - Puppeteer viewport (e.g. `width`, `height`, `deviceScaleFactor`)
 * @property {string | "transparent"} [backgroundColor] - Background color.
 * @property {import("@mermaid-js/mermaid-max").MaxInitializeConfig} [mermaidConfig] - Mermaid config.
 * @property {CustomFontCSS[]} [customFontCSS] - Custom CSS for embedding fonts. See {@link CustomFontCSS} for details.
 * @property {boolean} [fontEmbed] - Whether to embed used fonts into the SVG.
 * @property {"Letter" | "Legal" | "Tabloid" | "Ledger" | "A0" | "A1" | "A2" | "A3" | "A4" | "A5" | "A6"} [pdfPaperFormat] - If set, make a PDF of the given size, instead of scaling it to the diagram.
 * @property {string} [svgId] - The id attribute for the SVG element to be rendered.
 * @property {Record<string, URL>} [iconPacks] - Icon packages to use, in addition to Font Awesome (`fa`, `fas`, `fab`, `far`).
 */

/**
 * Render a mermaid diagram.
 *
 * @param {import("puppeteer").Browser | import("puppeteer").BrowserContext} browser - Puppeteer Browser
 * @param {string} definition - Mermaid diagram definition
 * @param {"svg" | "png" | "pdf"} outputFormat - Mermaid output format.
 * @param {ParseMDDOptions} [opt] - Options, see {@link ParseMDDOptions} for details.
 * @returns {Promise<{title: string | null, desc: string | null, data: Uint8Array, warnings: import("@mermaid-js/mermaid-max").Warning[]}>} The output file in bytes,
 * with optional metadata.
 */
async function renderMermaid(
  browser,
  definition,
  outputFormat,
  {
    size,
    viewport,
    backgroundColor = "white",
    mermaidConfig = {},
    customFontCSS = [],
    fontEmbed = true,
    pdfPaperFormat,
    svgId,
    iconPacks = {},
  } = {},
) {
  const page = await browser.newPage();
  page.on("console", (msg) => {
    if (msg.location().url?.includes("LICENSE")) {
      // These are normal HTTP 404 errors when we are searching for licenses
      // for fonts/CSS embedding
      return;
    }
    console.warn(msg.text());
  });
  try {
    if (viewport) {
      await page.setViewport(viewport);
    }
    const mermaidHTMLPath = path.join(__dirname, "..", "dist", "index.html");
    await page.goto(url.pathToFileURL(mermaidHTMLPath).href);
    await page.$eval(
      "body",
      (body, backgroundColor) => {
        body.style.background = backgroundColor;
      },
      backgroundColor,
    );

    const interceptor = new Interceptor();
    const mermaidUrl = await interceptor.fileUrlToInterceptUrl(
      url.pathToFileURL(mermaidESMPath),
    );
    const browserUtilsUrl = await interceptor.fileUrlToInterceptUrl(
      url.pathToFileURL(browserUtilsPath),
    );

    page.on("request", interceptor.interceptRequestHandler);
    await page.setRequestInterception(true);

    const cssImports = [
      ...Object.entries({
        "@fontsource-variable/recursive/index.css": {
          allowParentDirectoryLevel: 0,
        },
        "@fontsource/arimo/400.css": {
          allowParentDirectoryLevel: 0,
        },
        "@fontsource/arimo/400-italic.css": {
          allowParentDirectoryLevel: 0,
        },
        "@fontsource/arimo/700.css": {
          allowParentDirectoryLevel: 0,
        },
        "@fontsource/arimo/700-italic.css": {
          allowParentDirectoryLevel: 0,
        },
        "@fontsource/open-sans/400.css": {
          allowParentDirectoryLevel: 0,
        },
        "@fontsource/open-sans/400-italic.css": {
          allowParentDirectoryLevel: 0,
        },
      }).map(([cssImport, { allowParentDirectoryLevel }]) => ({
        cssUrl: new URL(resolve(cssImport, import.meta.url)),
        allowParentDirectoryLevel,
      })),
      ...customFontCSS,
    ];

    await Promise.all(
      cssImports.map(async ({ cssUrl, allowParentDirectoryLevel }) => {
        let href = cssUrl.href;
        if (cssUrl.protocol === "file:") {
          href = await interceptor.fileUrlToInterceptUrl(cssUrl, {
            allowParentDirectoryLevel,
          });
        }
        await page.evaluate(
          ({ href }) => {
            const link = document.createElement("link");
            link.setAttribute("crossorigin", "anonymous");
            link.setAttribute("rel", "stylesheet");
            link.setAttribute("href", href);
            link.setAttribute("class", "mermaid-cli-css");
            const loaded = /** @type {Promise<void>} */ (
              new Promise((resolve, reject) => {
                link.onload = () => resolve();
                link.onerror = () =>
                  reject(new Error(`Failed to load stylesheet: ${href}`));
              })
            );
            document.head.appendChild(link);
            return loaded;
          },
          { href },
        );
      }),
    );

    iconPacks = { ...fontAwesomeIconPacks, ...iconPacks };
    const resolvedIconPacks = Object.fromEntries(
      await Promise.all(
        Object.entries(iconPacks).map(async ([name, url]) => {
          if (url.protocol === "file:") {
            url = new URL(
              await interceptor.fileUrlToInterceptUrl(url, {
                allowParentDirectoryLevel: 0,
              }),
            );
          }
          return /** @type {const} */ ([name, url.href]);
        }),
      ),
    );

    const metadata = await page.$eval(
      "#container",
      async (
        container,
        {
          definition,
          mermaidConfig,
          size,
          backgroundColor,
          svgId,
          resolvedIconPacks,
          mermaidUrl,
        },
      ) => {
        /** @type {typeof import('@mermaid-js/mermaid-max')} */
        const { default: mermaid } = await import(mermaidUrl);
        await Promise.all(Array.from(document.fonts, (font) => font.load()));

        // lazy load icon packs
        mermaid.registerIconPacks(
          Object.entries(resolvedIconPacks).map(([packName, packUrl]) => {
            return {
              name: packName,
              loader: () =>
                fetch(packUrl)
                  .then((res) => res.json())
                  .catch(() => {
                    error(`Failed to fetch icon: ${packName}`);
                  }),
            };
          }),
        );
        mermaid.initialize({ startOnLoad: false, ...mermaidConfig });
        // should throw an error if mmd diagram is invalid
        const {
          svg: svgText,
          bindFunctions,
          warnings,
        } = await mermaid.render(svgId || "my-svg", definition, container);
        container.innerHTML = svgText;
        // Required for some plugins
        bindFunctions?.(container);

        const svg = container.getElementsByTagName?.("svg")?.[0];
        if (svg?.style) {
          svg.style.backgroundColor = backgroundColor;
        } else {
          console.warn("svg not found. Not applying background color.");
        }
        if (size) {
          // If the SVG has a maxWidth, set it to 4K resolution
          svg.style.maxWidth = `${size}px`;
          svg.style.maxHeight = `${size}px`;
          // in Mermaid v10.9.1, user journey diagrams have a fixed height (BUG??)
          // see https://github.com/mermaid-js/mermaid/commit/f86bdd648a354062656bc0c6610424ea20dcd052
          svg.removeAttribute("height");
        }

        // Finds SVG metadata for accessibility purposes
        /** SVG title */
        let title = null;
        // If <title> exists, it must be the first child Node,
        // see https://www.w3.org/TR/SVG11/struct.html#DescriptionAndTitleElements
        if (svg.firstChild instanceof SVGTitleElement) {
          title = svg.firstChild.textContent;
        } else {
          // Bug in Mermaid v13.0.0, the `auto` theme makes `<style>` the first child instead of `<title>`
          title = svg.querySelector(":scope > title")?.textContent ?? null;
        }
        /** SVG description. According to SVG spec, we should use the first one we find */
        let desc = null;
        for (const svgNode of svg.children) {
          if (svgNode instanceof SVGDescElement) {
            desc = svgNode.textContent;
          }
        }

        return {
          title,
          desc,
          warnings,
        };
      },
      {
        definition,
        mermaidConfig,
        size,
        backgroundColor,
        svgId,
        resolvedIconPacks,
        mermaidUrl,
      },
    );

    if (outputFormat === "svg") {
      const evalParams = {
        browserUtilsUrl,
        fontEmbed,
      };
      const svgXML = await page.$eval(
        "svg",
        async (svg, { browserUtilsUrl, fontEmbed }) => {
          if (fontEmbed) {
            // For SVGs, we need embed external fonts into the SVG.
            /** @type {typeof import('./browser/fontEmbedder.js')} */
            const { fontEmbedder } = await import(browserUtilsUrl);
            try {
              await fontEmbedder({
                document,
                svg,
              });
            } catch (error) {
              throw new Error(
                "Failed to embed fonts into SVG. Please report this error to https://github.com/mermaid-js/mermaid-cli/issues, and/or run using `--no-font-embed` if you don't need font embedding.",
                { cause: error },
              );
            }
          }

          // SVG might have HTML <foreignObject> that are not valid XML
          // E.g. <br> must be replaced with <br/>
          // Luckily the DOM Web API has the XMLSerializer for this
          const xmlSerializer = new XMLSerializer();
          return xmlSerializer.serializeToString(svg);
        },
        evalParams,
      );
      return {
        ...metadata,
        data: new TextEncoder().encode(svgXML),
      };
    } else if (outputFormat === "png") {
      const clip = await page.$eval(
        "svg",
        (svg, { size }) => {
          const aspectRatio =
            svg.viewBox.baseVal.width / svg.viewBox.baseVal.height;
          // Browsers always use 100% width by default, so we need to decrease
          // the width if the height would be 100%.
          if (size && aspectRatio < 1) {
            svg.style.maxWidth = `${Math.round(size * aspectRatio)}px`;
          }

          const react = svg.getBoundingClientRect();
          return {
            x: Math.floor(react.left),
            y: Math.floor(react.top),
            width: Math.ceil(react.width),
            height: Math.ceil(react.height),
          };
        },
        { size },
      );
      await page.setViewport({
        ...viewport,
        width: clip.x + clip.width,
        height: clip.y + clip.height,
      });
      return {
        ...metadata,
        data: await page.screenshot({
          clip,
          omitBackground: backgroundColor === "transparent",
        }),
      };
    } else {
      // pdf
      if (!pdfPaperFormat) {
        const clip = await page.$eval("svg", (svg) => {
          const react = svg.getBoundingClientRect();
          return {
            x: react.left,
            y: react.top,
            width: react.width,
            height: react.height,
          };
        });
        return {
          ...metadata,
          data: await page.pdf({
            omitBackground: backgroundColor === "transparent",
            printBackground: true,
            width: Math.ceil(clip.width) + clip.x * 2 + "px",
            height: Math.ceil(clip.height) + clip.y * 2 + "px",
            pageRanges: "1-1",
          }),
        };
      } else {
        return {
          ...metadata,
          data: await page.pdf({
            omitBackground: backgroundColor === "transparent",
            printBackground: true,
            format: pdfPaperFormat,
          }),
        };
      }
    }
  } finally {
    await page.close();
  }
}

/**
 * @typedef {object} MarkdownImageProps Markdown image properties
 * Used to create a markdown image that looks like `![alt](url "title")`
 * @property {string} url - Path to image.
 * @property {string} alt - Image alt text, required.
 * @property {string | null} [title] - Optional image title text.
 */

/**
 * Creates a markdown image syntax.
 *
 * @param {MarkdownImageProps} params - Parameters.
 * @returns {`![${string}](${string})`} The markdown image text.
 */
function markdownImage({ url, title, alt }) {
  // we can't use String.prototype.replaceAll since it's not supported in Node v14
  const altEscaped = alt.replace(/[[\]\\]/g, "\\$&");
  if (title) {
    const titleEscaped = title.replace(/["\\]/g, "\\$&");
    return `![${altEscaped}](${url} "${titleEscaped}")`;
  } else {
    return `![${altEscaped}](${url})`;
  }
}

/**
 * @typedef {<Arguments extends unknown[], ReturnType>(
 *  function_: (...arguments_: Arguments) => Promise<ReturnType>,
 *    ...arguments_: Arguments
 * ) => Promise<ReturnType>} Limiter - Adapted from `p-limit` package.
 */

/**
 * Renders a mermaid diagram or mermaid markdown file.
 *
 * @param {`${string}.${"md" | "markdown"}` | string | undefined} input - If this ends with `.md`/`.markdown`,
 * path to a markdown file containing mermaid.
 * If this is a string, loads the mermaid definition from the given file.
 * If this is `undefined`, loads the mermaid definition from stdin.
 * @param {`${string}.${"md" | "markdown" | "svg" | "png" | "pdf"}` | "/dev/stdout"} output - Path to the output file.
 * @param {Object} [opts] - Options
 * @param {import("puppeteer").LaunchOptions} [opts.puppeteerConfig] - Puppeteer launch options.
 * @param {boolean} [opts.quiet] - If set, suppress log output.
 * @param {"svg" | "png" | "pdf"} [opts.outputFormat] - Mermaid output format.
 * @param {string} [opts.artefacts] - Path to the artefacts directory.
 * Defaults to `output` extension. Overrides `output` extension if set.
 * @param {import("puppeteer").Browser} [opts.browser] - If set, reuses the given puppeteer browser instance instead of creating a new one.
 * This may leak cookies/cache between runs.
 * @param {Limiter} [opts.limiter] - If set, limiter function to avoid rendering too many diagrams in parallel.
 * @param {ParseMDDOptions} [opts.parseMMDOptions] - Options to pass to {@link parseMMDOptions}.
 */
async function run(
  input,
  output,
  {
    browser: userPassedBrowser,
    puppeteerConfig = {},
    quiet = false,
    outputFormat,
    parseMMDOptions: { mermaidConfig = {}, ...parseMMDOptions } = {},
    limiter = (x, ...args) => x(...args),
    artefacts,
  } = {},
) {
  const { info, warn } = logger(quiet);

  // TODO: should we use a Markdown parser like remark instead of rolling our own parser?
  const mermaidChartsInMarkdown =
    /^[^\S\n]*[`:]{3}(?:mermaid)([^\S\n]*\r?\n([\s\S]*?))[`:]{3}[^\S\n]*$/;
  const mermaidChartsInMarkdownRegexGlobal = new RegExp(
    mermaidChartsInMarkdown,
    "gm",
  );
  /**
   * @type {import('puppeteer').Browser | undefined}
   * Lazy-loaded browser instance, only created when needed.
   */
  let browser = userPassedBrowser;
  try {
    if (!outputFormat) {
      const outputFormatFromFilename =
        /**
         * @type {"md" | "markdown" | "svg" | "png" | "pdf"}
         */ (path.extname(output).replace(".", ""));
      if (
        outputFormatFromFilename === "md" ||
        outputFormatFromFilename === "markdown"
      ) {
        // fallback to svg in case no outputFormat is given and output file is MD
        outputFormat = "svg";
      } else {
        outputFormat = outputFormatFromFilename;
      }
    }
    if (!/(?:svg|png|pdf)$/.test(outputFormat)) {
      throw new Error('Output format must be one of "svg", "png" or "pdf"');
    }

    if (outputFormat === "png" || outputFormat === "pdf") {
      if (
        mermaidConfig.htmlLabels === undefined &&
        mermaidConfig.html?.labels === undefined &&
        mermaidConfig.securityLevel === undefined
      ) {
        warn(
          "Setting htmlLabels to true for PNG or PDF output. You can explicitly pass 'htmlLabels: false' to disable this.",
        );
        mermaidConfig = { ...mermaidConfig, htmlLabels: true };
      }
    } else if (outputFormat === "svg") {
      if (mermaidConfig?.output?.cssVariables === undefined) {
        warn(
          "Setting output.cssVariables to false for better compatibility with SVG programs. You can explicitly pass 'output: { cssVariables: true }' to disable this.",
        );
        mermaidConfig = {
          ...mermaidConfig,
          output: {
            ...mermaidConfig.output,
            cssVariables: false,
          },
        };
      }
    }

    const definition = await getInputData(input);
    if (input && /\.(md|markdown)$/.test(input)) {
      if (output === "/dev/stdout") {
        throw new Error("Cannot use `stdout` with markdown input");
      }

      const imagePromises = [];
      for (const mermaidCodeblockMatch of definition.matchAll(
        mermaidChartsInMarkdownRegexGlobal,
      )) {
        if (browser === undefined) {
          browser = await puppeteer.launch(puppeteerConfig);
        }
        const mermaidDefinition = mermaidCodeblockMatch[2];

        /** Output can be either a template image file, or a `.md` output file.
         *   If it is a template image file, use that to created numbered diagrams
         *     I.e. if "out.png", use "out-1.png", "out-2.png", etc
         *   If it is an output `.md` file, use that to base .svg numbered diagrams on
         *     I.e. if "out.md". use "out-1.svg", "out-2.svg", etc
         * @type {string}
         */
        let outputFile = output
          .replace(
            /(\.(md|markdown|png|svg|pdf))$/,
            `-${imagePromises.length + 1}$1`,
          )
          .replace(/\.(md|markdown)$/, `.${outputFormat}`);

        if (artefacts) {
          outputFile = path.resolve(artefacts, path.basename(outputFile));
        }

        const outputFileRelative = `./${path.relative(path.dirname(path.resolve(output)), path.resolve(outputFile))}`;

        const imagePromise = limiter(
          async (browser, outputFormat) => {
            const { title, desc, data, warnings } = await renderMermaid(
              browser,
              mermaidDefinition,
              outputFormat,
              {
                mermaidConfig,
                ...parseMMDOptions,
              },
            );
            await fs.promises.writeFile(outputFile, data);
            if (warnings.length) {
              info(
                ` ⚠️ ${outputFileRelative} completed with ${warnings.length} warnings.`,
              );
              warn(stringifyWarnings(output, warnings));
            } else {
              info(` ✅ ${outputFileRelative}`);
            }

            return {
              url: outputFileRelative,
              title,
              alt: desc,
            };
          },
          browser,
          outputFormat,
        );
        imagePromises.push(imagePromise);
      }

      if (imagePromises.length) {
        info(`Found ${imagePromises.length} mermaid charts in Markdown input`);
      } else {
        info("No mermaid charts found in Markdown input");
      }

      const images = await Promise.all(imagePromises);

      if (/\.(md|markdown)$/.test(output)) {
        const outDefinition = definition.replace(
          mermaidChartsInMarkdownRegexGlobal,
          (mermaidMd) => {
            // pop first image from front of array
            const { url, title, alt } =
              /**
               * @type {MarkdownImageProps} We use the same regex,
               * so we will never try to get too many objects from the array.
               * (aka `images.shift()` will never return `undefined`)
               */ (images.shift());
            // Preserve the opening fence's indentation so images stay in list items.
            const indent = mermaidMd.slice(0, mermaidMd.search(/\S/));
            // The match consumes the CR in CRLF but leaves the LF in the document.
            const cr = mermaidMd.endsWith("\r") ? "\r" : "";
            return (
              indent + markdownImage({ url, title, alt: alt || "diagram" }) + cr
            );
          },
        );
        await fs.promises.writeFile(output, outDefinition, "utf-8");
        info(` ✅ ${output}`);
      }
    } else {
      info("Generating single mermaid chart");
      browser ??= await puppeteer.launch(puppeteerConfig);
      const { data, warnings } = await renderMermaid(
        browser,
        definition,
        outputFormat,
        {
          mermaidConfig,
          ...parseMMDOptions,
        },
      );
      if (output === "/dev/stdout") {
        await promisify(process.stdout.write).call(process.stdout, data);
      } else {
        await fs.promises.writeFile(output, data);
        if (warnings.length) {
          warn(
            `⚠️ ${output} completed with ${warnings.length} warnings.\n${stringifyWarnings(output, warnings)}`,
          );
        }
      }
    }
  } finally {
    // Don't close the browser if it was passed in by the user
    if (browser !== userPassedBrowser) {
      await browser?.close?.();
    }
  }
}

export { run, renderMermaid, cli, error };
