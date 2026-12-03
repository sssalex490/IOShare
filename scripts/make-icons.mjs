// Renders PNG icons from public/icons/icon.svg (needs: npm i -D sharp)
import sharp from "sharp";
import { readFileSync } from "node:fs";

const svg = readFileSync("public/icons/icon.svg", "utf8");
const square = svg.replace(' rx="115"', ""); // full-bleed for apple-touch / maskable
const out = "public/icons/";

await sharp(Buffer.from(svg)).resize(192, 192).png().toFile(out + "icon-192.png");
await sharp(Buffer.from(svg)).resize(512, 512).png().toFile(out + "icon-512.png");
await sharp(Buffer.from(square)).resize(512, 512).png().toFile(out + "maskable-512.png");
await sharp(Buffer.from(square)).resize(180, 180).png().toFile(out + "apple-touch-icon.png");
console.log("icons written");
