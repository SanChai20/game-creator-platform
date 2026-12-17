// Backward-compat re-export; canonical source lives in src/contracts/game.ts.
export {
  MAX_BUTTONS,
  KEY_CODES,
  keyInfo,
  LIBRARY_PATH,
  detectKeys,
  layoutFor,
  parseControls,
  buildControls,
  sanitizeControls,
  type Stick,
  type TouchButton,
  type TouchControls,
  type ControlsIssue,
  type ControlsInput,
} from '../../src/contracts/game.ts';
