/** 事件目标归一化：事件里的 target 不保证是 Element。
 *  - selectstart 的 target 可能落在文本节点（Node.nodeType === 3）上，旧写法 `target?.closest(...)` 直接抛 TypeError，
 *    错误边界会把整页替换成崩溃提示（crash.log 里的真实来源）；
 *  - keydown 的 target 可能是 document / window。
 *  这里用 duck-typing 找到最近的元素再调用 closest，拿不到就返回 null，绝不抛错。
 *  纯函数，规则由 test/dom-target.test.ts 覆盖。
 */

export function closestFromTarget(target:EventTarget|null|undefined,selector:string):Element|null{
 if(!target)return null;
 const node=target as unknown as {nodeType?:unknown;parentElement?:Element|null;closest?:unknown};
 // 非元素节点（文本、注释、document、window 等）：先看父元素。
 if(typeof node.nodeType==='number'&&node.nodeType!==1){
  const parent=node.parentElement;
  return parent&&typeof parent.closest==='function'?parent.closest(selector):null;
 }
 return typeof node.closest==='function'?(node.closest as (value:string)=>Element|null).call(node,selector):null;
}
