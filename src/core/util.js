'use strict';
/** core/util.js —— 通用小工具（原 ego-adapter 内的 sleep/randomBetween 独立化） */

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

/** [min, max] 闭区间随机整数（页间/主页间拟人延迟用） */
function randomBetween([min, max]) {
  return Math.floor(min + Math.random() * (max - min));
}

export { sleep, randomBetween };
