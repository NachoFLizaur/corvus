import * as fs from 'node:fs';

export const fsFacade = {
  lstatSync: fs.lstatSync,
  statSync: fs.statSync,
  fstatSync: fs.fstatSync,
  readlinkSync: fs.readlinkSync,
  realpathSync: fs.realpathSync,
  readFileSync: fs.readFileSync,
  readdirSync: fs.readdirSync,
  openSync: fs.openSync,
  writeSync: fs.writeSync,
  fsyncSync: fs.fsyncSync,
  ftruncateSync: fs.ftruncateSync,
  closeSync: fs.closeSync,
  renameSync: fs.renameSync,
  unlinkSync: fs.unlinkSync,
  mkdirSync: fs.mkdirSync,
  rmdirSync: fs.rmdirSync,
};
