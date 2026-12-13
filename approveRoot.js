'use strict';

const vscode = require('vscode');

async function approveRoot(dir) {
  const choice = await vscode.window.showWarningMessage(
    `Allow Codient to read and edit files in this folder for the current chat?\n\n${dir}`,
    { modal: true },
    'Allow'
  );
  return choice === 'Allow';
}

module.exports = { approveRoot };
