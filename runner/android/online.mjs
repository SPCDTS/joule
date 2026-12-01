// Explicit online capabilities, independent of driver discovery. New/unreviewed methods stay denied.
export const capabilities = Object.freeze(['screen','interaction','sensitive']);
const methods = new Map();
for (const [cap,names] of [
 ['screen','get_screen_state find_nodes wait_for_node get_node_details wait_for_idle'],
 ['interaction','press_back press_home press_recents dismiss_keyboard tap long_press double_tap swipe scroll pinch click_node long_click_node tap_node scroll_to_node scroll_node'],
 ['sensitive','get_clipboard set_clipboard open_notifications open_quick_settings perform_node_action custom_gesture type_append_text type_insert_text type_replace_text type_clear_text press_key list_storage_locations list_files read_file write_file append_file file_replace delete_file open_app list_apps close_app'],
]) for(const name of names.split(' ')) methods.set('android_'+name,cap);
export const androidCapability = name => methods.get(name);

// A stricter future risk review must not accidentally leave a formerly routine gesture
// executable without approval. Screen capture is the intentionally explicit capability.
export function reviewedCapability(name,tier) {
 const cap=androidCapability(name);
 if(cap==='interaction')return tier==='interaction'?cap:undefined;
 if(cap==='screen')return (name==='android_wait_for_idle'?tier==='read':tier==='sensitive')?cap:undefined;
 return cap==='sensitive' && ['read','interaction','sensitive'].includes(tier) ? cap : undefined;
}

// Signed-in Worker and VPS use different wall clocks. Reserve 5 s inside the existing
// 60 s future ceiling; there is no grace after the absolute deadline.
export const MAX_CLAIM_FUTURE_MS=60_000;
export const CLAIM_SKEW_RESERVE_MS=5_000;
export const CLAIM_TTL_MS=MAX_CLAIM_FUTURE_MS-CLAIM_SKEW_RESERVE_MS;
export function issueAndroidClaim(claim,now=Date.now()) {
  if(typeof claim!=='string' || !/^[a-f0-9]{64}$/.test(claim) || !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(now+CLAIM_TTL_MS))throw Error('android_denied');
  return {claim,expires:now+CLAIM_TTL_MS};
}
