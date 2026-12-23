
use std::path::{Path, PathBuf};
use pt_bridge::{
    VcsDiffDocument, VcsSnapshot, VcsDiffSide,
    VcsDiffSpec, VcsFileLinesResponse,
};

/// Maximum number of lines returned by a single `vcs_file_lines` request.
pub const MAX_VCS_FILE_LINES_PER_REQUEST: u32 = 200;

use crate::env::{apply_augmented_path, REMOTE_PATH_EXPORT_PREFIX};
use crate::error::FleetError;
use crate::ssh::SshRunner;
pub(crate) fn validate_operand(value: &str, label: &str) -> Result<String, FleetError> {
    if value.is_empty() {
        return Err(FleetError::InvalidArgument(format!(
            "{label} must not be empty"
        )));
    }
    if value.contains('\0') {
        return Err(FleetError::InvalidArgument(format!(
            "{label} must not contain NUL bytes"
        )));
    }
    if value.starts_with('-') {
        return Err(FleetError::InvalidArgument(format!(
            "{label} must not start with '-'"
        )));
    }
    Ok(value.to_string())
}

fn validate_repo_rel_path(path: &str) -> Result<String, FleetError> {
    let path = validate_operand(path, "file path")?;
    if path.starts_with('/') || path.starts_with('\\') {
        return Err(FleetError::InvalidArgument(
            "file path must be repository-relative".to_string(),
        ));
    }
    let mut has_normal = false;
    for component in Path::new(&path).components() {
        match component {
            std::path::Component::Normal(_) => has_normal = true,
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_)
            | std::path::Component::CurDir => {
                return Err(FleetError::InvalidArgument(
                    "file path must not contain traversal or absolute components".to_string(),
                ));
            }
        }
    }
    if !has_normal {
        return Err(FleetError::InvalidArgument(
            "file path must not be empty".to_string(),
        ));
    }
    Ok(path)
}

fn slice_file_lines(
    path: String,
    content: &str,
    start_line: u32,
    end_line: u32,
) -> Result<VcsFileLinesResponse, FleetError> {
    if start_line == 0 || end_line == 0 || end_line < start_line {
        return Err(FleetError::InvalidArgument(format!(
            "invalid line range {start_line}..={end_line}"
        )));
    }
    let all_lines: Vec<String> = content
        .lines()
        .map(|line| line.trim_end_matches('\r').to_string())
        .collect();
    let total_lines = u32::try_from(all_lines.len()).unwrap_or(u32::MAX);
    if total_lines == 0 || start_line > total_lines {
        return Ok(VcsFileLinesResponse {
            path,
            start_line,
            end_line: start_line.saturating_sub(1),
            lines: Vec::new(),
            total_lines,
            truncated: false,
            has_more: false,
        });
    }
    let effective_end = start_line
        .saturating_add(MAX_VCS_FILE_LINES_PER_REQUEST - 1)
        .min(end_line);
    let clamped_end = effective_end.min(total_lines);
    let lines = all_lines[(start_line - 1) as usize..clamped_end as usize].to_vec();
    let truncated = effective_end < end_line && clamped_end < total_lines;
    let has_more = clamped_end < total_lines;
    Ok(VcsFileLinesResponse {
        path,
        start_line,
        end_line: clamped_end,
        lines,
        total_lines,
        truncated,
        has_more,
    })
}

use crate::jj::shell_quote;
use crate::{git,jj};
use std::ops::RangeInclusive;

pub(crate) struct Repo<'a> {
    pub path:PathBuf,
    pub remote:Option<(&'a dyn SshRunner,&'a str)>,
}

impl<'a> Repo<'a> {
    fn local(path:impl AsRef<Path>)->Self {
        Self{path:path.as_ref().into(),remote:None}
    }

    pub fn remote(runner:&'a dyn SshRunner,alias:&'a str,path:&str)->Self {
        Self{path:path.into(),remote:Some((runner,alias))}
    }

    async fn run(&self,bin:&str,args:&[&str],diff:bool)->Result<String,FleetError> {
        let (status,stdout,stderr)=if let Some((runner,alias))=self.remote {
            let path=validate_operand(&self.path.to_string_lossy(),"repository path")?;
            let mut command=format!("{REMOTE_PATH_EXPORT_PREFIX}cd -P -- {} && {bin}",shell_quote(&path));
            for arg in args {
                command.push(' ');
                command.push_str(&shell_quote(arg));
            }
            let out=if diff { runner.run_diff(alias,&command).await? } else { runner.run_command(alias,&command).await? };
            (out.status,out.stdout,out.stderr)
        } else {
            let mut cmd=tokio::process::Command::new(bin);
            apply_augmented_path(&mut cmd);
            cmd.current_dir(&self.path).args(args).kill_on_drop(true);
            let out=if diff {jj::run_diff(&mut cmd).await?} else {cmd.output().await?};
            (out.status.code(), String::from_utf8_lossy(&out.stdout).into_owned(),String::from_utf8_lossy(&out.stderr).into_owned())
        };
        if status!=Some(0) {
            return Err(FleetError::CommandFailed{command:format!("{bin} {}",args.first().unwrap_or(&"")),status,stderr:stderr.trim().into()});
        }
        Ok(stdout)
    }

    pub async fn jj(&self,op:Option<&str>,args:&[&str])->Result<String,FleetError> {
        let mut flags=vec!["--no-pager","--ignore-working-copy","--color","never"];
        if let Some(id)=op { flags.extend(["--at-operation",id]); }
        flags.extend(args);
        self.run("jj",&flags,args.first()==Some(&"diff")).await
    }

    pub async fn git(&self,args:&[&str])->Result<String,FleetError> {
        let mut flags=vec!["--no-optional-locks","--no-pager","-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null"];
        flags.extend(args);
        self.run("git",&flags,args.first()==Some(&"diff")).await
    }

    pub async fn shell(&self,script:&str,args:&[&str],diff:bool)->Result<String,FleetError> {
        let mut flags=vec!["-c",script,"pt-vcs"];
        flags.extend(args);
        self.run("sh",&flags,diff).await
    }

    async fn detect(mut self)->Result<(Self,bool),FleetError>{
        let (root,is_jj)=match self.jj(None,&["root"]).await {
            Ok(root)=>(root,true),
            Err(_)=>(self.git(&["rev-parse","--show-toplevel"]).await?,false),
        };
        self.path=root.trim_end_matches(['\n','\r']).into();
        Ok((self,is_jj))
    }

    async fn registered(self)->Result<Vec<(String,PathBuf)>,FleetError> {
        let (repo,is_jj)=self.detect().await?;
        let raw=if is_jj {repo.jj(None,&["workspace","list","-T",r#"root ++ "\0""#]).await?}
            else {repo.git(&["worktree","list","--porcelain","-z"]).await?};
        let mut entries=Vec::new();
        for field in raw.split('\0') {
            let root=if is_jj {field} else if let Some(path)=field.strip_prefix("worktree "){path}else{continue};
            let path=Path::new(root);
            if !path.is_absolute() || path==repo.path {continue;}
            if repo.remote.is_none() && !path.is_dir(){continue;}
            let key=if path.parent()==Some(&repo.path.join(".workspaces")) {
                let name=path.file_name().unwrap().to_string_lossy();
                jj::validate_workspace_name(&name)?
            } else {root.into()};
            entries.push((key,path.to_owned()));
        }
        entries.sort();
        Ok(entries)
    }

    pub async fn workspaces(self)->Result<Vec<String>,FleetError>{
        Ok(self.registered().await?.into_iter().map(|(key,_)|key).collect())
    }

    pub async fn select(self,workspace:Option<&str>)->Result<Self,FleetError>{
        let Some(key)=workspace else {return Ok(self)};
        let remote=self.remote;
        let (_,path)=self.registered().await?.into_iter().find(|(k,_)|k==key)
            .ok_or_else(||FleetError::InvalidArgument(format!("Unknown workspace: {key}")))?;
        if path.to_string_lossy()!=key && remote.is_none(){
            jj::resolve_local_jj_workspace(path.parent().unwrap().parent().unwrap(),Some(key))?;
        }
        let repo=Self{path,remote};
        if remote.is_some() && repo.shell("pwd -P",&[],false).await?.trim_end()!=repo.path.to_string_lossy() {
            return Err(FleetError::InvalidArgument("Workspace path changed".into()));
        }
        Ok(repo)
    }

    pub async fn diff(self,spec:&VcsDiffSpec,paths:Option<&[String]>)->Result<VcsDiffDocument,FleetError> {
        match spec {
            VcsDiffSpec::Range{from,to}=>{validate_operand(from,"from")?;validate_operand(to,"to")?;}
            VcsDiffSpec::Revision{rev}=>{validate_operand(rev,"revision")?;}
            _=>{}
        }
        for path in paths.unwrap_or_default(){validate_operand(path,"path")?;}
        let (repo,is_jj)=self.detect().await?;
        if is_jj {jj::diff(&repo,spec,paths).await} else {git::diff(&repo,spec,paths).await}
    }

    pub async fn lines(self,pin:&VcsSnapshot,side:VcsDiffSide,path:&str,range:RangeInclusive<u32>)->Result<VcsFileLinesResponse,FleetError> {
        let path=validate_repo_rel_path(path)?;
        if *range.start()==0 || range.is_empty(){return Err(FleetError::InvalidArgument("Invalid line range".into()));}
        let (repo,is_jj)=self.detect().await?;
        let id=match side {VcsDiffSide::Old=>&pin.resolved_from_commit,VcsDiffSide::New=>&pin.resolved_to_commit};
        let id=id.as_deref().ok_or_else(||FleetError::InvalidArgument("No unique context for a merged tree".into()))?;
        validate_id(id)?;
        let text=if pin.live_side==Some(side){
            let tree=pin.live_tree.as_deref().ok_or_else(||FleetError::InvalidArgument("Missing working tree snapshot".into()))?;
            validate_id(tree)?;
            git::live_file(&repo,tree,id,&path).await?
        }else if is_jj {
            let op=pin.operation_id.as_deref().ok_or_else(||FleetError::InvalidArgument("Missing jj operation".into()))?;
            validate_id(op)?;
            repo.jj(Some(op),&["file","show","-r",id,"--",&format!("root-file:{path}")]).await?
        }else{
            repo.git(&["cat-file","blob",&format!("{id}:{path}")]).await?
        };
        slice_file_lines(path,&text,*range.start(),*range.end())
    }
}

fn validate_id(id:&str)->Result<(),FleetError>{
    if !matches!(id.len(),40|64|128) || !id.bytes().all(|b|b.is_ascii_hexdigit()) {
        return Err(FleetError::InvalidArgument("Invalid snapshot ID".into()));
    }
    Ok(())
}

pub async fn list_vcs_workspaces(path:impl AsRef<Path>)->Result<Vec<String>,FleetError>{
    Repo::local(path).workspaces().await
}
pub async fn resolve_vcs_workspace(path:impl AsRef<Path>,workspace:Option<&str>)->Result<PathBuf,FleetError>{
    Ok(Repo::local(path).select(workspace).await?.path)
}
pub async fn get_vcs_diff(path:impl AsRef<Path>,spec:&VcsDiffSpec,paths:Option<&[String]>)->Result<VcsDiffDocument,FleetError>{
    Repo::local(path).diff(spec,paths).await
}
pub async fn vcs_file_lines(repo:impl AsRef<Path>,snapshot:&VcsSnapshot,side:VcsDiffSide,path:&str,start:u32,end:u32)->Result<VcsFileLinesResponse,FleetError>{
    Repo::local(repo).lines(snapshot,side,path,start..=end).await
}
