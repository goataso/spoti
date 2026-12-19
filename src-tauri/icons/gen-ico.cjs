const fs = require('fs');
const path = require('path');

const src = 'C:\\Users\\AliSo\\Downloads\\OIG2.png';
const outDir = path.join(__dirname);

// Read the JPG and create a canvas to resize
// Since we don't have canvas, let's just create a minimal valid ICO
// using the existing PNG files we already generated

// Read the 256x256 PNG we already generated
const pngPath = src
if (!fs.existsSync(pngPath)) {
    console.error('256x256.png not found');
    process.exit(1);
}

const pngData = fs.readFileSync(pngPath);

// ICO header (6 bytes)
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);    // reserved
header.writeUInt16LE(1, 2);    // type = 1 (icon)
header.writeUInt16LE(1, 4);    // count = 1 image

// Directory entry (16 bytes)
const dirEntry = Buffer.alloc(16);
dirEntry.writeUInt8(255, 0);   // width = 256 (0 means 256)
dirEntry.writeUInt8(255, 1);   // height = 256
dirEntry.writeUInt8(0, 2);     // color count
dirEntry.writeUInt8(0, 3);     // reserved
dirEntry.writeUInt16LE(1, 4);  // color planes
dirEntry.writeUInt16LE(32, 6); // bits per pixel
dirEntry.writeUInt32LE(pngData.length, 8); // size of image data
dirEntry.writeUInt32LE(22, 12); // offset to image data (6 + 16)

// Combine
const icoData = Buffer.concat([header, dirEntry, pngData]);
fs.writeFileSync(path.join(outDir, 'icon.ico'), icoData);

console.log('ICO generated:', icoData.length, 'bytes');
