"use strict";

const child_process = require("child_process");
const path = require("path");
const scoped = require("./scoped-fs.cjs");
const fs = scoped.fs;

const cstr_classic_edition = "classic";
const cstr_remastered_edition = "remastered";
const cstr_brain_dirname = "项目大脑";
const cstr_classic_startup_name = "启动.md";
const cstr_remastered_startup_relative = path.join("启动区", "启动.md");
const cstr_user_dirname = "用户";
const cstr_identity_relative = path.join("用户", "用户关系网络", "用户身份表.json");
const cstr_work_state_name = "work_state.json";
const cstr_task_state_name = "task.json";
const cstr_change_list_name = "修改文件清单.json";
const cstr_classic_task_dirname = "tasks";
const cstr_classic_mission_dirname = "mission";
const cstr_classic_meeting_relative = path.join("docs", "meeting");
const cstr_remastered_daily_task_relative = path.join("办公区", "日常任务");
const cstr_remastered_project_relative = path.join("办公区", "项目");
const cstr_remastered_child_task_dirname = "子任务";
const cstr_remastered_meeting_relative = "会议区";
const cstr_remastered_minutes_relative = path.join("会议区", "会议纪要");
const cstr_minutes_marker = "纪要";
const cstr_jump_personal = "personal";
const cstr_jump_tasks = "tasks";
const cstr_jump_latest_task = "latest_task";
const cstr_jump_current_task = "current_task";
const cstr_jump_meetings = "meetings";
const cstr_jump_latest_meeting = "latest_meeting";
const cstr_jump_inbox = "inbox";
const cstr_jump_agents = "agents";
const cstr_classic_inbox_dirname = "收件";
const cstr_remastered_inbox_relative = path.join("办公区", "信箱");
const cstr_classic_agent_dirname = "项目专家";
const cstr_remastered_agent_dirname = "项目智能体";
const cn_task_walk_depth_limit = 4;
const cn_task_parent_walk_limit = 16;
const cn_manifest_task_limit = 40;
const cn_manifest_time_budget_ms = 600;
const cn_manifest_file_byte_limit = 3145728;

function is_plain_object(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function is_safe_path_segment(segment) {
    if (typeof segment !== "string" || segment.length === 0) {
        return false;
    }
    if (segment === "." || segment === "..") {
        return false;
    }
    if (segment.includes("/") || segment.includes("\\") || segment.includes("\0")) {
        return false;
    }
    return true;
}

function read_json_object(file_path) {
    let text = "";
    try {
        text = fs.readFileSync(file_path, "utf8");
    } catch (error) {
        if (error && error.code === "ENOENT") {
            return null;
        }
        throw error;
    }
    let parsed = null;
    try {
        parsed = JSON.parse(text);
    } catch (error) {
        return null;
    }
    if (!is_plain_object(parsed)) {
        return null;
    }
    return parsed;
}

function detect_edition(brain_root) {
    const has_classic = fs.existsSync(path.join(brain_root, cstr_classic_startup_name));
    const has_remastered = fs.existsSync(path.join(brain_root, cstr_remastered_startup_relative));
    if (has_classic && !has_remastered) {
        return cstr_classic_edition;
    }
    if (has_remastered && !has_classic) {
        return cstr_remastered_edition;
    }
    if (!has_classic && !has_remastered) {
        return null;
    }
    if (fs.existsSync(path.join(brain_root, cstr_classic_meeting_relative))) {
        return cstr_classic_edition;
    }
    if (fs.existsSync(path.join(brain_root, cstr_remastered_meeting_relative))) {
        return cstr_remastered_edition;
    }
    return cstr_classic_edition;
}

function find_repo_root(brain_root) {
    const parent_path = path.dirname(brain_root);
    if (fs.existsSync(path.join(parent_path, cstr_work_state_name))) {
        return parent_path;
    }
    if (fs.existsSync(path.join(brain_root, cstr_work_state_name))) {
        return brain_root;
    }
    return parent_path;
}

function detect_brain_from_workspace_folder(workspace_folder) {
    const candidate_list = [
        path.join(workspace_folder, cstr_brain_dirname),
        workspace_folder
    ];
    for (const brain_root of candidate_list) {
        const edition = detect_edition(brain_root);
        if (edition === null) {
            continue;
        }
        return {
            brain_root: path.resolve(brain_root),
            repo_root: path.resolve(find_repo_root(brain_root)),
            edition
        };
    }
    return null;
}

function choose_brain(workspace_folder_list, hinted_path_list) {
    const brain_list = [];
    for (const workspace_folder of workspace_folder_list) {
        const brain = detect_brain_from_workspace_folder(workspace_folder);
        if (brain !== null) {
            brain_list.push(brain);
        }
    }
    if (brain_list.length === 0) {
        return null;
    }
    for (const hinted_path of hinted_path_list) {
        if (typeof hinted_path !== "string" || hinted_path.length === 0) {
            continue;
        }
        const resolved_hint = path.resolve(hinted_path);
        for (const brain of brain_list) {
            const relative_path = path.relative(brain.repo_root, resolved_hint);
            if (!relative_path.startsWith("..") && !path.isAbsolute(relative_path)) {
                return brain;
            }
        }
    }
    return brain_list[0];
}

function read_identity_key_from_state(state) {
    if (!is_plain_object(state)) {
        return null;
    }
    if (is_safe_path_segment(state.author)) {
        return state.author;
    }
    if (is_safe_path_segment(state.user_id)) {
        return state.user_id;
    }
    return null;
}

function read_command_text(command_name, argument_list, cwd_path) {
    try {
        const output = child_process.execFileSync(command_name, argument_list, {
            cwd: cwd_path,
            timeout: 700,
            windowsHide: true,
            env: Object.assign({}, process.env, { LC_ALL: "C", LANG: "C", LANGUAGE: "C" })
        });
        return output.toString("utf8");
    } catch (error) {
        return "";
    }
}

function read_repository_host(repo_root) {
    const text = read_command_text("svn", ["info", "--show-item", "repos-root-url"], repo_root);
    const match = text.match(/https?:\/\/([^/\s]+)/i);
    if (!match) {
        return "";
    }
    return match[1].split(":")[0].toLowerCase();
}

function read_svn_username(repo_root) {
    const text = read_command_text("svn", ["auth"], repo_root);
    if (text.length === 0) {
        return null;
    }
    const host = read_repository_host(repo_root);
    const matched_name_list = [];
    const all_name_list = [];
    const block_list = text.split(/^-{5,}\s*$/m);
    for (const block of block_list) {
        const name_match = block.match(/^Username:\s*(\S+)\s*$/m);
        if (!name_match || !is_safe_path_segment(name_match[1])) {
            continue;
        }
        all_name_list.push(name_match[1]);
        if (host.length > 0 && block.toLowerCase().indexOf(host) !== -1) {
            matched_name_list.push(name_match[1]);
        }
    }
    const chosen_list = matched_name_list.length > 0 ? matched_name_list : all_name_list;
    const unique_name_list = Array.from(new Set(chosen_list));
    if (unique_name_list.length === 1) {
        return unique_name_list[0];
    }
    return null;
}

function read_author_key(brain, svn_alias) {
    const state_path_list = [
        path.join(brain.brain_root, cstr_work_state_name),
        path.join(brain.repo_root, cstr_work_state_name)
    ];
    for (const state_path of state_path_list) {
        const identity_key = read_identity_key_from_state(read_json_object(state_path));
        if (identity_key !== null) {
            return identity_key;
        }
    }
    if (is_safe_path_segment(svn_alias)) {
        return svn_alias;
    }
    return read_svn_username(brain.repo_root);
}

function find_personal_folder_name(brain, author_key) {
    if (brain.edition !== cstr_remastered_edition) {
        return author_key;
    }
    const identity = read_json_object(path.join(brain.brain_root, cstr_identity_relative));
    if (identity === null || !Array.isArray(identity.users)) {
        return author_key;
    }
    for (const row of identity.users) {
        if (!is_plain_object(row) || !is_safe_path_segment(row.folder_name)) {
            continue;
        }
        if (row.user_id === author_key || row.display_name === author_key) {
            return row.folder_name;
        }
        if (Array.isArray(row.svn_author_aliases) && row.svn_author_aliases.indexOf(author_key) !== -1) {
            return row.folder_name;
        }
    }
    return author_key;
}

function entry_is_directory(parent_path, entry) {
    if (entry.isDirectory()) {
        return true;
    }
    if (!entry.isSymbolicLink()) {
        return false;
    }
    try {
        return fs.statSync(path.join(parent_path, entry.name)).isDirectory();
    } catch (error) {
        if (error && error.code === "BRAIN_LIMIT") throw error;
        return false;
    }
}

function list_child_directory_list(parent_path) {
    let entry_list = [];
    try {
        entry_list = fs.readdirSync(parent_path, { withFileTypes: true });
    } catch (error) {
        if (error && error.code === "ENOENT") {
            return [];
        }
        throw error;
    }
    const directory_list = [];
    for (const entry of entry_list) {
        if (entry.name === ".svn" || entry.name.startsWith(".")) {
            continue;
        }
        if (!entry_is_directory(parent_path, entry)) {
            continue;
        }
        directory_list.push(path.join(parent_path, entry.name));
    }
    return directory_list;
}

function list_child_path_list(parent_path) {
    let entry_list = [];
    try {
        entry_list = fs.readdirSync(parent_path, { withFileTypes: true });
    } catch (error) {
        if (error && error.code === "ENOENT") {
            return [];
        }
        throw error;
    }
    const child_list = [];
    for (const entry of entry_list) {
        if (entry.name === ".svn" || entry.name.startsWith(".")) {
            continue;
        }
        const base_name = entry.name.toLowerCase();
        if (base_name === "index.md" || base_name === "readme.md") {
            continue;
        }
        child_list.push(path.join(parent_path, entry.name));
    }
    return child_list;
}

function read_mtime_ms(target_path) {
    try {
        const mtime_ms = fs.statSync(target_path).mtimeMs;
        if (!Number.isFinite(mtime_ms)) {
            return null;
        }
        return mtime_ms;
    } catch (error) {
        if (error && (error.code === "ENOENT" || error.code === "EACCES")) {
            return null;
        }
        throw error;
    }
}

function choose_latest_path(path_list, read_time_ms) {
    let chosen_path = null;
    let chosen_mtime_ms = -1;
    for (const candidate_path of path_list) {
        const mtime_ms = read_time_ms(candidate_path);
        if (mtime_ms === null) {
            continue;
        }
        const is_newer = mtime_ms > chosen_mtime_ms;
        const is_tie = mtime_ms === chosen_mtime_ms && chosen_path !== null && candidate_path > chosen_path;
        if (is_newer || is_tie) {
            chosen_path = candidate_path;
            chosen_mtime_ms = mtime_ms;
        }
    }
    return chosen_path;
}

function read_task_mtime_ms(task_directory) {
    const task_json_mtime_ms = read_mtime_ms(path.join(task_directory, cstr_task_state_name));
    if (task_json_mtime_ms !== null) {
        return task_json_mtime_ms;
    }
    return read_mtime_ms(task_directory);
}

function collect_task_directory_list(parent_path, depth, found_list, seen_key_set) {
    if (depth > cn_task_walk_depth_limit || !fs.existsSync(parent_path)) {
        return;
    }
    if (depth > 0 && fs.existsSync(path.join(parent_path, cstr_task_state_name))) {
        const task_key = path.resolve(parent_path).toLowerCase();
        if (!seen_key_set.has(task_key)) {
            seen_key_set.add(task_key);
            found_list.push(parent_path);
        }
    }
    if (depth === cn_task_walk_depth_limit) {
        return;
    }
    for (const child_path of list_child_directory_list(parent_path)) {
        collect_task_directory_list(child_path, depth + 1, found_list, seen_key_set);
    }
}

function list_task_directory_list(brain, personal_directory) {
    const found_list = [];
    const seen_key_set = new Set();
    const classic_root_list = [path.join(personal_directory, cstr_classic_task_dirname)];
    const mission_list = list_child_directory_list(path.join(personal_directory, cstr_classic_mission_dirname));
    for (const mission_directory of mission_list) {
        classic_root_list.push(path.join(mission_directory, cstr_classic_task_dirname));
    }
    const remastered_root_list = [path.join(personal_directory, cstr_remastered_daily_task_relative)];
    const project_list = list_child_directory_list(path.join(personal_directory, cstr_remastered_project_relative));
    for (const project_directory of project_list) {
        remastered_root_list.push(path.join(project_directory, cstr_remastered_child_task_dirname));
    }
    const ordered_root_list = brain.edition === cstr_remastered_edition
        ? remastered_root_list.concat(classic_root_list)
        : classic_root_list.concat(remastered_root_list);
    for (const root_path of ordered_root_list) {
        collect_task_directory_list(root_path, 0, found_list, seen_key_set);
    }
    return found_list;
}

function directory_exists(target_path) {
    try {
        return fs.statSync(target_path).isDirectory();
    } catch (error) {
        if (error && (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "EACCES")) {
            return false;
        }
        throw error;
    }
}

function first_existing_directory(path_list) {
    for (const candidate_path of path_list) {
        if (directory_exists(candidate_path)) {
            return candidate_path;
        }
    }
    return null;
}

function order_by_edition(brain, classic_path, remastered_path) {
    if (brain.edition === cstr_remastered_edition) {
        return [remastered_path, classic_path];
    }
    return [classic_path, remastered_path];
}

function meeting_root_for(brain, jump_kind) {
    const classic_meeting = path.join(brain.brain_root, cstr_classic_meeting_relative);
    const remastered_area = path.join(brain.brain_root, cstr_remastered_meeting_relative);
    const remastered_minutes = path.join(brain.brain_root, cstr_remastered_minutes_relative);
    if (jump_kind === cstr_jump_latest_meeting) {
        const minutes_directory = first_existing_directory(order_by_edition(brain, classic_meeting, remastered_minutes));
        if (minutes_directory !== null) {
            return minutes_directory;
        }
    }
    const area_directory = first_existing_directory(order_by_edition(brain, classic_meeting, remastered_area));
    if (area_directory !== null) {
        return area_directory;
    }
    if (brain.edition === cstr_remastered_edition) {
        return jump_kind === cstr_jump_latest_meeting ? remastered_minutes : remastered_area;
    }
    return classic_meeting;
}

function find_minutes_inside_directory(directory_path) {
    const file_list = [];
    for (const child_path of list_child_path_list(directory_path)) {
        try {
            if (fs.statSync(child_path).isFile()) {
                file_list.push(child_path);
            }
        } catch (error) {
            if (error && (error.code === "ENOENT" || error.code === "EACCES")) {
                continue;
            }
            throw error;
        }
    }
    const minutes_list = file_list.filter((file_path) => path.basename(file_path).includes(cstr_minutes_marker));
    if (minutes_list.length > 0) {
        return choose_latest_path(minutes_list, read_mtime_ms);
    }
    const markdown_list = file_list.filter((file_path) => path.extname(file_path).toLowerCase() === ".md");
    if (markdown_list.length > 0) {
        return choose_latest_path(markdown_list, read_mtime_ms);
    }
    return directory_path;
}

function read_name_date_number(file_path) {
    const base_name = path.basename(file_path);
    const separated = base_name.match(/(20\d{2})[-_.](\d{2})[-_.](\d{2})/);
    if (separated) {
        return Number(separated[1] + separated[2] + separated[3]);
    }
    const compact = base_name.match(/(20\d{2})(\d{2})(\d{2})/);
    if (compact) {
        return Number(compact[1] + compact[2] + compact[3]);
    }
    return null;
}

function choose_latest_meeting_entry(entry_list) {
    let chosen_path = null;
    let chosen_date_number = -1;
    let chosen_mtime_ms = -1;
    for (const entry of entry_list) {
        const name_date_number = read_name_date_number(entry.date_path);
        const mtime_ms = read_mtime_ms(entry.target_path);
        const safe_date_number = name_date_number === null ? -1 : name_date_number;
        const safe_mtime_ms = mtime_ms === null ? -1 : mtime_ms;
        const is_newer_date = safe_date_number > chosen_date_number;
        const is_same_date_newer_file = safe_date_number === chosen_date_number && safe_mtime_ms > chosen_mtime_ms;
        if (chosen_path === null || is_newer_date || is_same_date_newer_file) {
            chosen_path = entry.target_path;
            chosen_date_number = safe_date_number;
            chosen_mtime_ms = safe_mtime_ms;
        }
    }
    return chosen_path;
}

function find_latest_meeting_minutes(meeting_root) {
    const file_list = [];
    const directory_list = [];
    for (const child_path of list_child_path_list(meeting_root)) {
        if (path.basename(child_path).includes("原始")) {
            continue;
        }
        let stat = null;
        try {
            stat = fs.statSync(child_path);
        } catch (error) {
            if (error && (error.code === "ENOENT" || error.code === "EACCES")) {
                continue;
            }
            throw error;
        }
        if (stat.isDirectory()) {
            directory_list.push(child_path);
        } else {
            file_list.push(child_path);
        }
    }
    const entry_list = [];
    for (const file_path of file_list) {
        entry_list.push({ target_path: file_path, date_path: file_path });
    }
    for (const directory_path of directory_list) {
        const inside_path = find_minutes_inside_directory(directory_path);
        const inside_date_number = read_name_date_number(inside_path);
        entry_list.push({
            target_path: inside_path,
            date_path: inside_date_number === null ? directory_path : inside_path
        });
    }
    return choose_latest_meeting_entry(entry_list);
}

function resolve_inside_root(root_path, raw_path) {
    if (typeof raw_path !== "string" || raw_path.length === 0 || raw_path.includes("\0")) {
        return null;
    }
    const root_resolved = path.resolve(root_path);
    const segment_list = raw_path.split(/[\\/]/);
    if (segment_list.indexOf("..") !== -1) {
        return null;
    }
    const candidate_path = path.isAbsolute(raw_path) ? path.resolve(raw_path) : path.resolve(root_resolved, raw_path);
    const relative_path = path.relative(root_resolved, candidate_path);
    if (relative_path.startsWith("..") || path.isAbsolute(relative_path)) {
        return null;
    }
    return candidate_path;
}

function is_same_or_inside_path(parent_path, child_path) {
    const parent_key = path.resolve(parent_path).toLowerCase();
    const child_key = path.resolve(child_path).toLowerCase();
    if (child_key === parent_key) {
        return true;
    }
    return child_key.startsWith(parent_key.endsWith(path.sep) ? parent_key : parent_key + path.sep);
}

function try_real_path(target_path) {
    try {
        return fs.realpathSync.native(target_path);
    } catch (error) {
        if (error && error.code === "BRAIN_LIMIT") throw error;
        return null;
    }
}

// 项目大脑可能被多个工作区文件夹同时看到（例如 Sword3_Classic\项目大脑 是指向 trunk\项目大脑 的联接）。
// 把这些别名统一折回当前选中的 brain.brain_root，对话里的路径和修改清单里的路径才能比对到一起。
function build_brain_alias_list(brain, workspace_folder_list) {
    const alias_list = [];
    const seen_key_set = new Set();
    function add_alias(from_path) {
        if (typeof from_path !== "string" || from_path.length === 0) {
            return;
        }
        const resolved = path.resolve(from_path);
        const key = resolved.toLowerCase();
        if (seen_key_set.has(key)) {
            return;
        }
        seen_key_set.add(key);
        alias_list.push(resolved);
    }
    add_alias(brain.brain_root);
    const brain_real = try_real_path(brain.brain_root);
    add_alias(brain_real);
    for (const workspace_folder of workspace_folder_list) {
        for (const candidate_path of [path.join(workspace_folder, cstr_brain_dirname), workspace_folder]) {
            const candidate_real = try_real_path(candidate_path);
            if (candidate_real === null || brain_real === null) {
                continue;
            }
            if (path.resolve(candidate_real).toLowerCase() !== path.resolve(brain_real).toLowerCase()) {
                continue;
            }
            add_alias(candidate_path);
            add_alias(candidate_real);
        }
    }
    return alias_list;
}

function map_path_into_brain(brain, alias_list, file_path) {
    const resolved_path = path.resolve(file_path);
    for (const alias_path of alias_list) {
        if (is_same_or_inside_path(alias_path, resolved_path)) {
            return path.join(brain.brain_root, resolved_path.slice(alias_path.length));
        }
    }
    return resolved_path;
}

function make_path_key_builder(brain, workspace_folder_list) {
    const alias_list = build_brain_alias_list(brain, workspace_folder_list);
    return {
        alias_list,
        to_brain_path: (file_path) => map_path_into_brain(brain, alias_list, file_path),
        to_key: (file_path) => map_path_into_brain(brain, alias_list, file_path).toLowerCase()
    };
}

function read_unit_root_list(unit) {
    const root_list = [];
    for (const raw_root of [unit.working_copy_root, unit.repository_root]) {
        if (typeof raw_root === "string" && raw_root.length > 0) {
            root_list.push(raw_root);
        }
    }
    if (typeof unit.unit_hint === "string") {
        const colon_match = unit.unit_hint.match(/^[A-Za-z0-9_-]+:(.+)$/);
        if (colon_match && /^[A-Za-z]:[\\/]/.test(colon_match[1])) {
            root_list.push(colon_match[1]);
        } else if (/^[A-Za-z]:[\\/]/.test(unit.unit_hint)) {
            root_list.push(unit.unit_hint);
        }
    }
    return root_list;
}

// 修改文件清单里的 path 相对「这个单元对应的仓库根」。缘起产品库是 trunk，代码库是 Sword3_Classic，
// 单元里写了 working_copy_root、repository_root 或 code-working-copy:<根> 的，按它自己的根算；
// 其余按当前窗口的仓库根和每个工作区文件夹都试一遍，再统一折回项目大脑别名。
function read_manifest_key_set(task_directory, brain, workspace_folder_list, key_builder) {
    const manifest_path = path.join(task_directory, cstr_change_list_name);
    const manifest_mtime_ms = read_mtime_ms(manifest_path);
    const key_set = new Set();
    if (manifest_mtime_ms === null) {
        return key_set;
    }
    if (fs.statSync(manifest_path).size > cn_manifest_file_byte_limit) {
        return key_set;
    }
    const manifest = read_json_object(manifest_path);
    if (manifest === null || !Array.isArray(manifest.units)) {
        return key_set;
    }
    for (const unit of manifest.units) {
        if (!is_plain_object(unit) || !Array.isArray(unit.repository_relative_entries)) {
            continue;
        }
        const root_list = read_unit_root_list(unit).concat([brain.repo_root], workspace_folder_list);
        for (const entry of unit.repository_relative_entries) {
            if (!is_plain_object(entry) || typeof entry.path !== "string") {
                continue;
            }
            for (const root_path of root_list) {
                const resolved_path = resolve_inside_root(root_path, entry.path);
                if (resolved_path !== null) {
                    key_set.add(key_builder.to_key(resolved_path));
                }
            }
        }
    }
    return key_set;
}

function find_task_directory_from_file(file_path, brain_root) {
    if (typeof file_path !== "string" || file_path.length === 0) {
        return null;
    }
    let current_path = path.resolve(file_path);
    const brain_resolved = path.resolve(brain_root);
    for (let depth = 0; depth < cn_task_parent_walk_limit; depth += 1) {
        const relative_path = path.relative(brain_resolved, current_path);
        if (relative_path.startsWith("..") || path.isAbsolute(relative_path)) {
            return null;
        }
        if (fs.existsSync(path.join(current_path, cstr_task_state_name))) {
            const part_list = relative_path.split(path.sep);
            const is_task_folder = part_list.indexOf(cstr_classic_task_dirname) !== -1
                || part_list.indexOf(cstr_remastered_child_task_dirname) !== -1
                || part_list.indexOf("日常任务") !== -1;
            if (is_task_folder) {
                return current_path;
            }
        }
        const parent_path = path.dirname(current_path);
        if (parent_path === current_path) {
            return null;
        }
        current_path = parent_path;
    }
    return null;
}

function resolve_session_path(raw_path, workspace_folder_list, repo_root) {
    if (typeof raw_path !== "string") {
        return null;
    }
    const trimmed = raw_path.trim();
    if (trimmed.length === 0 || trimmed.includes("\0")) {
        return null;
    }
    if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
        return path.resolve(trimmed);
    }
    const root_list = [repo_root].concat(workspace_folder_list);
    for (const root_path of root_list) {
        const candidate_path = resolve_inside_root(root_path, trimmed);
        if (candidate_path !== null && fs.existsSync(candidate_path)) {
            return candidate_path;
        }
    }
    return resolve_inside_root(repo_root, trimmed);
}

function count_task_hits(brain, key_builder, path_list) {
    const count_by_directory = new Map();
    for (const file_path of path_list) {
        if (typeof file_path !== "string" || file_path.length === 0) {
            continue;
        }
        const mapped_path = key_builder.to_brain_path(file_path);
        const task_directory = find_task_directory_from_file(mapped_path, brain.brain_root);
        if (task_directory === null) {
            continue;
        }
        const previous_count = count_by_directory.get(task_directory);
        const base_count = previous_count === undefined ? 0 : previous_count;
        count_by_directory.set(task_directory, base_count + 1);
    }
    return count_by_directory;
}

function pick_highest_task(count_by_directory) {
    let chosen_directory = null;
    let chosen_count = 0;
    let chosen_mtime_ms = -1;
    for (const [task_directory, count] of count_by_directory) {
        const mtime_ms = read_task_mtime_ms(task_directory);
        const safe_mtime_ms = mtime_ms === null ? 0 : mtime_ms;
        const is_better_count = count > chosen_count;
        const is_tie = count === chosen_count && safe_mtime_ms > chosen_mtime_ms;
        if (is_better_count || is_tie) {
            chosen_directory = task_directory;
            chosen_count = count;
            chosen_mtime_ms = safe_mtime_ms;
        }
    }
    return chosen_directory;
}

// 候选任务：按任务状态文件的修改时间从新到旧，只取最近 cn_manifest_task_limit 个。每个任务的修改时间只取一次再排序，不在比较函数里反复读磁盘。
function list_candidate_task_directory_list(brain, personal_directory) {
    const dated_list = list_task_directory_list(brain, personal_directory).map((task_directory) => {
        const mtime_ms = read_task_mtime_ms(task_directory);
        return { task_directory, mtime_ms: mtime_ms === null ? 0 : mtime_ms };
    });
    dated_list.sort((left, right) => right.mtime_ms - left.mtime_ms);
    return dated_list.slice(0, cn_manifest_task_limit).map((item) => item.task_directory);
}

// 测速脚本用：返回当前窗口的候选任务目录（和对修改清单时用的同一份队列）。
function list_candidate_tasks_for_workspace(workspace_folder_list, author_key) {
    const brain = choose_brain(workspace_folder_list, []);
    if (brain === null) {
        return [];
    }
    const resolved_author = is_safe_path_segment(author_key) ? author_key : read_author_key(brain);
    if (resolved_author === null) {
        return [];
    }
    const personal_directory = path.join(brain.brain_root, cstr_user_dirname, find_personal_folder_name(brain, resolved_author));
    return list_candidate_task_directory_list(brain, personal_directory);
}

// 把路径清单对到任务的修改文件清单。只看最近改过的 cn_manifest_task_limit 个任务，并且有时间上限，不遍历全部历史。
function find_task_by_manifest(brain, personal_directory, workspace_folder_list, key_builder, path_list) {
    const stat = { task_directory: null, scanned_count: 0, truncated: false };
    const key_set = new Set();
    for (const file_path of path_list) {
        if (typeof file_path !== "string" || file_path.length === 0) {
            continue;
        }
        key_set.add(key_builder.to_key(file_path));
    }
    if (key_set.size === 0) {
        return stat;
    }
    const started_ms = Date.now();
    const count_by_directory = new Map();
    for (const task_directory of list_candidate_task_directory_list(brain, personal_directory)) {
        if (Date.now() - started_ms > cn_manifest_time_budget_ms) {
            stat.truncated = true;
            break;
        }
        stat.scanned_count += 1;
        for (const manifest_key of read_manifest_key_set(task_directory, brain, workspace_folder_list, key_builder)) {
            if (key_set.has(manifest_key)) {
                const previous_count = count_by_directory.get(task_directory);
                const base_count = previous_count === undefined ? 0 : previous_count;
                count_by_directory.set(task_directory, base_count + 1);
            }
        }
    }
    stat.task_directory = pick_highest_task(count_by_directory);
    return stat;
}

function missing_target(message) { return { target_path: null, message } }
function find_jump_target_impl(request) {
    const workspace = Array.isArray(request.workspace_folder_list) ? request.workspace_folder_list : [];
    const brain = choose_brain(workspace, []);
    if (!brain) return missing_target("当前工作区没有找到项目大脑。");
    const author = is_safe_path_segment(request.author_key) ? request.author_key : read_author_key(brain, request.svn_alias);
    if (!author) return missing_target("没有对上个人目录，请填写项目大脑账号。");
    const personal = path.join(brain.brain_root, cstr_user_dirname, find_personal_folder_name(brain, author));
    if (!directory_exists(personal)) return missing_target("没有找到你的个人区目录。");
    const kind = request.jump_kind;
    const ordered = (classic, remastered) => first_existing_directory(order_by_edition(brain, classic, remastered));
    let target = null;
    if (kind === cstr_jump_personal) target = personal;
    else if (kind === cstr_jump_tasks) target = ordered(path.join(personal, cstr_classic_task_dirname), path.join(personal, cstr_remastered_daily_task_relative));
    else if (kind === cstr_jump_inbox) target = ordered(path.join(personal, cstr_classic_inbox_dirname), path.join(personal, cstr_remastered_inbox_relative));
    else if (kind === cstr_jump_agents) target = ordered(path.join(brain.brain_root, cstr_classic_agent_dirname), path.join(brain.brain_root, cstr_remastered_agent_dirname));
    else if (kind === cstr_jump_latest_task) target = choose_latest_path(list_task_directory_list(brain, personal), read_task_mtime_ms);
    else if (kind === cstr_jump_current_task) {
        const input = request.cc_haha_evidence || {};
        const key_builder = make_path_key_builder(brain, workspace);
        const paths = (values) => (Array.isArray(values) ? values : []).map((value) => resolve_session_path(value, workspace, brain.repo_root)).filter(Boolean);
        const prompt = paths(input.prompt_paths);
        const changed = paths(input.changed_paths);
        for (const candidate of prompt) {
            target = pick_highest_task(count_task_hits(brain, key_builder, [candidate]));
            if (target) break;
        }
        if (!target) target = pick_highest_task(count_task_hits(brain, key_builder, changed));
        if (!target) target = find_task_by_manifest(brain, personal, workspace, key_builder, changed).task_directory;
        if (!target) return missing_target("没有对上当前会话的任务文件夹。");
    } else if (kind === cstr_jump_meetings || kind === cstr_jump_latest_meeting) {
        const meeting = meeting_root_for(brain, kind);
        target = kind === cstr_jump_meetings ? (directory_exists(meeting) ? meeting : null) : find_latest_meeting_minutes(meeting);
    } else return missing_target("不认识这个跳转按钮。");
    return target ? { target_path: target, message: "" } : missing_target("没有找到对应的目录或文件。");
}
function find_jump_target(request) {
    const root = Array.isArray(request.workspace_folder_list) ? request.workspace_folder_list[0] : null;
    return scoped.withRoot(root, () => find_jump_target_impl(request));
}
function resolve_author_for_workspace(root) {
    return scoped.withRoot(root, () => {
        const brain = choose_brain([root], []);
        return brain ? read_author_key(brain) : null;
    });
}
module.exports = { find_jump_target, resolve_author_for_workspace };
