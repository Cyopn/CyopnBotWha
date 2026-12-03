const fs = require("fs");
const path = require("path");

const tempDirectory = path.resolve(__dirname, "..", "temp");

const ensureTempDirectory = () => fs.promises.mkdir(tempDirectory, { recursive: true });

const ensureTempDirectorySync = () => fs.mkdirSync(tempDirectory, { recursive: true });

const tempPath = (...segments) => path.join(tempDirectory, ...segments);

module.exports = {
    tempDirectory,
    ensureTempDirectory,
    ensureTempDirectorySync,
    tempPath,
};
