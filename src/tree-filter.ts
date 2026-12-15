/** 路径目录的文件夹名筛选（2026-12-14）。
 *
 *  纯函数：按名称子串过滤目录树，返回仍然可见的节点。
 *  可见规则：
 *  - 名称命中的节点本身；
 *  - 命中节点的全部祖先（保留层级路径，深层命中也能看见）；
 *  - 命中节点的全部后代（命中文件夹后仍能看到它下面的目录）。
 *  大小写不敏感，词首尾空白忽略；空词返回原数组（清空输入即恢复完整目录）。
 */
export type TreeItem={path:string;parent:string|null;name:string};

export function filterTreeNodes<T extends TreeItem>(nodes:T[],term:string):T[]{
 const needle=term.trim().toLowerCase();
 if(!needle)return nodes;
 const byPath=new Map(nodes.map(node=>[node.path,node]));
 const children=new Map<string,T[]>();
 for(const node of nodes){
  if(!node.parent)continue;
  const list=children.get(node.parent);
  if(list)list.push(node);else children.set(node.parent,[node]);
 }
 const keep=new Set<string>();
 const addAncestors=(node:T)=>{
  let current:T|undefined=node;
  while(current&&!keep.has(current.path)){
   keep.add(current.path);
   current=current.parent?byPath.get(current.parent):undefined;
  }
 };
 const addDescendants=(node:T)=>{
  for(const child of children.get(node.path)??[]){
   if(!keep.has(child.path)){keep.add(child.path);addDescendants(child);}
  }
 };
 for(const node of nodes){
  if(node.name.toLowerCase().includes(needle)){addAncestors(node);addDescendants(node);}
 }
 return nodes.filter(node=>keep.has(node.path));
}
