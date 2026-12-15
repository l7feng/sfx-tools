/** 拖出（列表素材 / 3B 选区临时片段）进行中与结束后的短暂宽限期。
 *  期间窗口内收到的系统拖入事件视为「拖回取消」，不当作导入新文件夹处理。 */
let active=false,graceUntil=0;
export function beginDragOut(){active=true;}
export function endDragOut(){active=false;graceUntil=Date.now()+1500;}
export function isDragOutBack(){return active||Date.now()<graceUntil;}
