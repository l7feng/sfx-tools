import {invoke} from '@tauri-apps/api/core';

export type CacheGroup={id:string;label:string;path:string;files:number;bytes:number};
/** D:\Apps\sfxtools 五子目录里的一类；app 只读展示，其余四类可在设置里更改（下次启动生效）。 */
export type StorageRoot={
 kind:string;label:string;description:string;path:string;active_path:string;default_path:string;
 custom:boolean;restart_required:boolean;editable:boolean;fallback_note:string|null;files:number;bytes:number;
};
export type MigrationNotice={
 time:string;legacy:string;catalog_status:string;catalog_bytes:number;copied_files:number;copied_bytes:number;warnings:string[];
};
export type StorageInfo={
 enabled:boolean;base:string;base_fallback:boolean;config_path:string;database_bytes:number;backup_root:string;
 roots:StorageRoot[];wave_groups:CacheGroup[];temp_groups:CacheGroup[];migration:MigrationNotice|null;restart_required:boolean;
};
export type CleanResult={files:number;bytes:number;groups:number};
export type Pregenerate={
 status:string;total:number;done:number;skipped:number;failed:number;
 error:string|null;current:string|null;cancelable:boolean;
};
export type OutputDevice={id:string;name:string};
export type BackupItem={name:string;path:string;bytes:number;created:string};
export type BackupResult={name:string;path:string;bytes:number;catalog_bytes:number;integrity:string;manifest:string};

export const settingsApi={
 storageInfo:()=>invoke<StorageInfo>('settings_storage_info'),
 setStoragePath:(kind:string,path:string|null)=>invoke<StorageInfo>('settings_storage_set_path',{kind,path}),
 pickFolder:(initial:string|null,title?:string)=>invoke<string|null>('settings_pick_folder',{initial,title:title??null}),
 clipsDir:()=>invoke<string>('settings_clips_dir'),
 setCacheEnabled:(enabled:boolean)=>invoke<StorageInfo>('settings_cache_set_enabled',{enabled}),
 clearCache:(groups:string[])=>invoke<CleanResult>('settings_cache_clear',{groups}),
 clearTemp:()=>invoke<CleanResult>('settings_temp_clear'),
 openFolder:(path:string)=>invoke<void>('settings_open_folder',{path}),
 pregenerate:(scope:string,library:string|null,folder:string|null)=>invoke<void>('settings_cache_pregenerate',{scope,library,folder}),
 progress:()=>invoke<Pregenerate|null>('settings_cache_progress'),
 cancel:()=>invoke<void>('settings_cache_cancel'),
 outputDevices:()=>invoke<OutputDevice[]>('settings_output_devices'),
 setDevice:(name:string)=>invoke<void>('settings_player_set_device',{name}),
 backupList:()=>invoke<BackupItem[]>('settings_backup_list'),
 backupCreate:(snapshot:unknown)=>invoke<BackupResult>('settings_backup_create',{snapshot}),
};

/** 片段/处理结果导出时「选择文件夹」的默认初始目录（clips\）；拿不到时返回 null，不阻断用户另选。 */
export async function clipsInitialFolder():Promise<string|null>{
 try{return await settingsApi.clipsDir();}catch{return null;}
}

export function formatSize(bytes:number){
 if(!Number.isFinite(bytes)||bytes<=0)return '0 B';
 const units=['B','KB','MB','GB','TB'];
 const index=Math.min(units.length-1,Math.floor(Math.log(bytes)/Math.log(1024)));
 const value=bytes/1024**index;
 return `${value>=10||index===0?Math.round(value):value.toFixed(1)} ${units[index]}`;
}

/** 把 UTC+8 的 `YYYYMMDD-HHMMSS` 迁移时间戳显示成 `YYYY-MM-DD HH:mm`。 */
export function formatStamp(stamp:string){
 const match=/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})/.exec(stamp);
 return match?`${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}`:stamp;
}

/** 备份里带上全部本应用的 localStorage：主题、偏好、布局、列设置、工具页草稿等。 */
export function settingsSnapshot():Record<string,string|null>{
 const out:Record<string,string|null>={};
 try{
  for(let index=0;index<localStorage.length;index++){
   const key=localStorage.key(index);
   if(key&&/^(sound-workbench|sfx-tools)/.test(key))out[key]=localStorage.getItem(key);
  }
 }catch{/* 存储不可用时只备份数据库，不阻断 */}
 return out;
}

export function totalOf(groups:CacheGroup[]){
 return groups.reduce((sum,group)=>({files:sum.files+group.files,bytes:sum.bytes+group.bytes}),{files:0,bytes:0});
}
