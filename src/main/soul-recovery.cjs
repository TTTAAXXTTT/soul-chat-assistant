const uiFailures = new Set([
  'screen_mismatch',
  'android_unavailable','bridge_failure','android_bridge_timeout'
]);
const obstructions = new Set([
  'ui_obstructed','element_unavailable','keyboard_busy','send_control_missing','draft_unverified','directory_partial'
]);

function canRecoverSoul(error) {
  return error?.uncertain === true || uiFailures.has(error?.code);
}

function isSoulDeviceDisconnected(error) {
  return error?.code === 'device_not_authorized' && error.uncertain !== true;
}

function isSoulObstruction(error) {
  return error?.uncertain !== true && obstructions.has(error?.code);
}

async function restartSoul(runtime,device,tab,{encounters = false} = {}) {
  return runtime.bridge({op:'soul',action:'restart',device,tab,...encounters && {encounters:true}});
}

module.exports = {canRecoverSoul,isSoulDeviceDisconnected,isSoulObstruction,restartSoul};
