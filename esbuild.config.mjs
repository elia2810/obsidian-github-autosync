import esbuild from "esbuild";
const prod = process.argv[2] === "production";
await esbuild.build({
	entryPoints: ["src/main.ts"],
	bundle: true,
	external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
	format: "cjs",
	target: "es2020",
	platform: "browser",
	sourcemap: prod ? false : "inline",
	minify: false,
	treeShaking: true,
	outfile: "main.js",
	logLevel: "info",
});
