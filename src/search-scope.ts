/** 2026-12-14：搜索固定为全库范围，不再提供「当前文件夹内搜索」。
 *
 *  「搜索框文字」与「搜索是否生效」是两件事：
 *  - 输入、点放大镜、按回车 → 进入搜索态，后端忽略当前目录，在整个库（音效库／音乐库）里搜；
 *  - 点左侧「路径目录」里的文件夹 → 退出搜索态，直接显示该文件夹的素材；输入框文字保留，
 *    想回到搜索结果，重新点放大镜或按回车即可；
 *  - 非搜索态一律按当前目录浏览，搜索词不参与过滤（哪怕输入框里还留着上次的词）。
 *
 *  两个函数都是纯函数，规则由 test/search-scope.test.ts 直接覆盖。
 */

/** 后端实际使用的查询词：只有搜索态才带词。 */
export function effectiveQuery(query:string,searching:boolean){
 return searching?query:'';
}

/** 后端实际使用的目录：搜索态且词不为空时置空＝全库范围；否则按当前目录浏览。 */
export function effectiveFolder(folder:string|null,query:string,searching:boolean){
 return searching&&query.trim()?null:folder;
}
