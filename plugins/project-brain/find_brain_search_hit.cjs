"use strict";

const scoped = require("./scoped-fs.cjs");
const fs = scoped.fs;
const path = require("path");

const cstr_classic_edition = "classic";
const cstr_remastered_edition = "remastered";
const cstr_brain_dirname = "项目大脑";
const cstr_classic_startup_name = "启动.md";
const cstr_remastered_startup_relative = path.join("启动区", "启动.md");
const cstr_user_dirname = "用户";
const cstr_relation_dirname = "用户关系网络";
const cstr_identity_relative = path.join("用户", "用户关系网络", "用户身份表.json");
const cstr_work_state_name = "work_state.json";
const cstr_classic_task_dirname = "tasks";
const cstr_classic_mission_dirname = "mission";
const cstr_classic_inbox_dirname = "收件";
const cstr_classic_meeting_relative = path.join("docs", "meeting");
const cstr_remastered_daily_task_relative = path.join("办公区", "日常任务");
const cstr_remastered_project_relative = path.join("办公区", "项目");
const cstr_remastered_child_task_dirname = "子任务";
const cstr_remastered_inbox_relative = path.join("办公区", "信箱");
const cstr_remastered_meeting_relative = "会议区";
const cstr_object_task = "task";
const cstr_object_project = "project";
const cstr_object_meeting = "meeting";
const cstr_object_letter = "letter";
const cstr_scope_mine = "mine";
const cstr_scope_everyone = "everyone";
const cstr_match_title = "title";
const cstr_match_body = "body";
const cstr_skip_svn_name = ".svn";
const cstr_skip_outbox_name = "发件";
const cstr_skip_classic_agent_name = "项目专家";
const cstr_skip_remastered_agent_name = "项目智能体";
const cstr_raw_record_dirname = "原始记录";
const cstr_message_no_brain = "没有找到项目大脑。";
const cstr_message_no_account = "没有找到当前账号。";
const cstr_message_bad_search = "搜索条件不对。";
const cstr_task_artifact_name_list = ["process.md", "design.md", "任务范围.md"];
const cstr_project_artifact_name_list = ["使命章程.md", "成功标准.md"];
const cn_meeting_walk_depth_limit = 4;
const cn_body_byte_limit = 1048576;
const cn_nul_probe_byte_count = 1024;
const cn_object_rank_task = 0;
const cn_object_rank_project = 1;
const cn_object_rank_meeting = 2;
const cn_object_rank_letter = 3;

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

function ascii_lower(text) {
    return text.replace(/[A-Z]/g, function (char) {
        return String.fromCharCode(char.charCodeAt(0) + 32);
    });
}

function parse_query_token_list(query_folded) {
    const positive_list = [];
    const negative_list = [];
    const part_list = query_folded.split(/\s+/);
    for (let index = 0; index < part_list.length; index += 1) {
        const part = part_list[index];
        if (part.length === 0 || part === "-") {
            continue;
        }
        if (part.charAt(0) === "-" && part.length > 1) {
            negative_list.push(part.slice(1));
            continue;
        }
        positive_list.push(part);
    }
    return {
        positive_list: positive_list,
        negative_list: negative_list
    };
}

function query_has_token(query_folded) {
    const parsed = parse_query_token_list(query_folded);
    return parsed.positive_list.length > 0 || parsed.negative_list.length > 0;
}

// 空格拆开的词都要出现，不必相邻，也不必按输入顺序。减号开头的词不能出现。
function text_has_query(text, query_folded) {
    const parsed = parse_query_token_list(query_folded);
    if (parsed.positive_list.length === 0 && parsed.negative_list.length === 0) {
        return false;
    }
    const folded = ascii_lower(text);
    for (let index = 0; index < parsed.positive_list.length; index += 1) {
        if (folded.indexOf(parsed.positive_list[index]) === -1) {
            return false;
        }
    }
    for (let index = 0; index < parsed.negative_list.length; index += 1) {
        if (folded.indexOf(parsed.negative_list[index]) !== -1) {
            return false;
        }
    }
    return true;
}

function is_inside_path(parent_path, child_path) {
    const relative_path = path.relative(path.resolve(parent_path), path.resolve(child_path));
    if (relative_path.length === 0) {
        return true;
    }
    if (path.isAbsolute(relative_path)) {
        return false;
    }
    const part_list = relative_path.split(path.sep);
    if (part_list.indexOf("..") !== -1) {
        return false;
    }
    return true;
}

function try_real_path(target_path) {
    try {
        return fs.realpathSync.native(target_path);
    } catch (error) {
        if (error && error.code === "ENOENT") {
            return null;
        }
        throw error;
    }
}

// 项目大脑目录本身可能是联接。普通文件的 realpath 会落到联接目标上，仍算在大脑里。
// 只有链到大脑根和联接目标之外的符号链接才丢掉。
function is_inside_brain(brain, candidate_path) {
    if (is_inside_path(brain.brain_root, candidate_path)) {
        return true;
    }
    if (typeof brain.brain_real_root === "string" && brain.brain_real_root.length > 0) {
        return is_inside_path(brain.brain_real_root, candidate_path);
    }
    return false;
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
    if (typeof workspace_folder !== "string" || workspace_folder.length === 0 || workspace_folder.includes("\0")) {
        return null;
    }
    const resolved_folder = path.resolve(workspace_folder);
    const candidate_list = [
        path.join(resolved_folder, cstr_brain_dirname),
        resolved_folder
    ];
    for (const brain_root of candidate_list) {
        const edition = detect_edition(brain_root);
        if (edition === null) {
            continue;
        }
        const resolved_brain = path.resolve(brain_root);
        return {
            brain_root: resolved_brain,
            brain_real_root: try_real_path(resolved_brain),
            repo_root: path.resolve(find_repo_root(resolved_brain)),
            edition: edition
        };
    }
    return null;
}

function choose_first_brain(workspace_folder_list) {
    for (const workspace_folder of workspace_folder_list) {
        const brain = detect_brain_from_workspace_folder(workspace_folder);
        if (brain !== null) {
            return brain;
        }
    }
    return null;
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

function read_author_key_from_disk(brain) {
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
    return null;
}

function resolve_author_key(brain, author_key) {
    if (is_safe_path_segment(author_key)) {
        return author_key;
    }
    return read_author_key_from_disk(brain);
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

function is_skipped_entry_name(name) {
    if (name === cstr_skip_svn_name || name === cstr_skip_outbox_name) {
        return true;
    }
    if (name === cstr_skip_classic_agent_name || name === cstr_skip_remastered_agent_name) {
        return true;
    }
    return false;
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
        if (error && error.code === "ENOENT") {
            return false;
        }
        throw error;
    }
}

function symlink_stays_inside_brain(brain, target_path) {
    const real_path = try_real_path(target_path);
    if (real_path === null) {
        return false;
    }
    return is_inside_brain(brain, real_path);
}

function list_classified_entry_list(parent_path, brain) {
    let entry_list = [];
    try {
        entry_list = fs.readdirSync(parent_path, { withFileTypes: true });
    } catch (error) {
        if (error && error.code === "ENOENT") {
            return [];
        }
        throw error;
    }
    const item_list = [];
    for (const entry of entry_list) {
        if (is_skipped_entry_name(entry.name)) {
            continue;
        }
        const child_path = path.join(parent_path, entry.name);
        if (entry.isSymbolicLink() && !symlink_stays_inside_brain(brain, child_path)) {
            continue;
        }
        const is_directory = entry_is_directory(parent_path, entry);
        if (is_directory && entry.name.startsWith(".")) {
            continue;
        }
        item_list.push({
            name: entry.name,
            child_path: child_path,
            is_directory: is_directory
        });
    }
    return item_list;
}

function list_child_directory_list(parent_path, brain) {
    const directory_list = [];
    for (const item of list_classified_entry_list(parent_path, brain)) {
        if (item.is_directory) {
            directory_list.push(item.child_path);
        }
    }
    return directory_list;
}

function is_body_file_name(file_name) {
    const extension = path.extname(file_name);
    if (extension.length === 0) {
        return true;
    }
    const lowered = ascii_lower(extension);
    if (lowered === ".md" || lowered === ".txt") {
        return true;
    }
    return false;
}

function read_body_text(file_path) {
    let stat = null;
    try {
        stat = fs.statSync(file_path);
    } catch (error) {
        if (error && error.code === "ENOENT") {
            return null;
        }
        throw error;
    }
    if (!stat.isFile()) {
        return null;
    }
    if (stat.size > cn_body_byte_limit) {
        return null;
    }
    let buffer = null;
    try {
        buffer = fs.readFileSync(file_path);
    } catch (error) {
        if (error && error.code === "ENOENT") {
            return null;
        }
        throw error;
    }
    if (buffer.length > cn_body_byte_limit) {
        return null;
    }
    const probe_length = buffer.length < cn_nul_probe_byte_count ? buffer.length : cn_nul_probe_byte_count;
    if (buffer.subarray(0, probe_length).includes(0)) {
        return null;
    }
    return buffer.toString("utf8");
}

function path_key(target_path) {
    const resolved_path = path.resolve(target_path);
    if (process.platform === "win32") {
        return resolved_path.toLowerCase();
    }
    return resolved_path;
}

function make_hit_collector(brain) {
    const hit_list = [];
    const seen_key_set = new Set();
    return {
        hit_list: hit_list,
        add_hit: function (target_path, object_code) {
            const real_path = try_real_path(target_path);
            if (real_path === null || !is_inside_brain(brain, real_path)) {
                return;
            }
            const key = path_key(real_path) + "\0" + object_code;
            if (seen_key_set.has(key)) {
                return;
            }
            seen_key_set.add(key);
            hit_list.push({
                target_path: path.resolve(target_path),
                object_code: object_code,
                name: path.basename(target_path)
            });
        }
    };
}

function consider_body_file(file_path, object_code, query_folded, brain, collector) {
    if (!is_body_file_name(path.basename(file_path))) {
        return;
    }
    const real_path = try_real_path(file_path);
    if (real_path === null || !is_inside_brain(brain, real_path)) {
        return;
    }
    const text = read_body_text(file_path);
    if (text === null) {
        return;
    }
    if (!text_has_query(text, query_folded)) {
        return;
    }
    collector.add_hit(file_path, object_code);
}

function collect_directory_object_hits(directory_list, object_code, artifact_name_list, match_code, query_folded, brain, collector) {
    for (const directory_path of directory_list) {
        if (match_code === cstr_match_title) {
            if (text_has_query(path.basename(directory_path), query_folded)) {
                collector.add_hit(directory_path, object_code);
            }
            continue;
        }
        for (const artifact_name of artifact_name_list) {
            consider_body_file(path.join(directory_path, artifact_name), object_code, query_folded, brain, collector);
        }
    }
}

function list_classic_task_directory_list(personal_directory, brain) {
    const found_list = [];
    for (const task_directory of list_child_directory_list(path.join(personal_directory, cstr_classic_task_dirname), brain)) {
        found_list.push(task_directory);
    }
    for (const mission_directory of list_child_directory_list(path.join(personal_directory, cstr_classic_mission_dirname), brain)) {
        for (const task_directory of list_child_directory_list(path.join(mission_directory, cstr_classic_task_dirname), brain)) {
            found_list.push(task_directory);
        }
    }
    return found_list;
}

function list_classic_project_directory_list(personal_directory, brain) {
    const found_list = [];
    for (const item of list_classified_entry_list(path.join(personal_directory, cstr_classic_mission_dirname), brain)) {
        if (!item.is_directory) {
            continue;
        }
        if (item.name === cstr_classic_task_dirname) {
            continue;
        }
        found_list.push(item.child_path);
    }
    return found_list;
}

function list_remastered_task_directory_list(personal_directory, brain) {
    const found_list = [];
    for (const task_directory of list_child_directory_list(path.join(personal_directory, cstr_remastered_daily_task_relative), brain)) {
        found_list.push(task_directory);
    }
    for (const project_directory of list_child_directory_list(path.join(personal_directory, cstr_remastered_project_relative), brain)) {
        for (const task_directory of list_child_directory_list(path.join(project_directory, cstr_remastered_child_task_dirname), brain)) {
            found_list.push(task_directory);
        }
    }
    return found_list;
}

function list_remastered_project_directory_list(personal_directory, brain) {
    return list_child_directory_list(path.join(personal_directory, cstr_remastered_project_relative), brain);
}

function collect_letter_hits(inbox_path, match_code, query_folded, brain, collector) {
    for (const item of list_classified_entry_list(inbox_path, brain)) {
        if (match_code === cstr_match_title) {
            if (text_has_query(item.name, query_folded)) {
                collector.add_hit(item.child_path, cstr_object_letter);
            }
            continue;
        }
        if (item.is_directory) {
            for (const inner of list_classified_entry_list(item.child_path, brain)) {
                if (inner.is_directory) {
                    continue;
                }
                consider_body_file(inner.child_path, cstr_object_letter, query_folded, brain, collector);
            }
            continue;
        }
        consider_body_file(item.child_path, cstr_object_letter, query_folded, brain, collector);
    }
}

function walk_meeting_directory(directory_path, depth, match_code, query_folded, brain, collector) {
    if (depth >= cn_meeting_walk_depth_limit) {
        return;
    }
    for (const item of list_classified_entry_list(directory_path, brain)) {
        if (item.is_directory && item.name === cstr_raw_record_dirname) {
            continue;
        }
        if (match_code === cstr_match_title) {
            // 会议标题只比文件名。目录名留给任务和项目。
            if (!item.is_directory && text_has_query(item.name, query_folded)) {
                collector.add_hit(item.child_path, cstr_object_meeting);
            }
        } else if (!item.is_directory) {
            consider_body_file(item.child_path, cstr_object_meeting, query_folded, brain, collector);
        }
        if (item.is_directory) {
            walk_meeting_directory(item.child_path, depth + 1, match_code, query_folded, brain, collector);
        }
    }
}

function meeting_root_for(brain) {
    if (brain.edition === cstr_remastered_edition) {
        return path.join(brain.brain_root, cstr_remastered_meeting_relative);
    }
    return path.join(brain.brain_root, cstr_classic_meeting_relative);
}

function list_scope_directory_list(brain, author_key, scope_code) {
    const user_root = path.join(brain.brain_root, cstr_user_dirname);
    if (scope_code === cstr_scope_mine) {
        return [path.join(user_root, find_personal_folder_name(brain, author_key))];
    }
    const directory_list = [];
    for (const item of list_classified_entry_list(user_root, brain)) {
        if (!item.is_directory) {
            continue;
        }
        if (item.name === cstr_relation_dirname) {
            continue;
        }
        directory_list.push(item.child_path);
    }
    return directory_list;
}

function collect_personal_hits(brain, personal_directory, type_set, match_code, query_folded, collector) {
    if (brain.edition === cstr_remastered_edition) {
        if (type_set.has(cstr_object_task)) {
            collect_directory_object_hits(
                list_remastered_task_directory_list(personal_directory, brain),
                cstr_object_task,
                cstr_task_artifact_name_list,
                match_code,
                query_folded,
                brain,
                collector
            );
        }
        if (type_set.has(cstr_object_project)) {
            collect_directory_object_hits(
                list_remastered_project_directory_list(personal_directory, brain),
                cstr_object_project,
                cstr_project_artifact_name_list,
                match_code,
                query_folded,
                brain,
                collector
            );
        }
        if (type_set.has(cstr_object_letter)) {
            collect_letter_hits(
                path.join(personal_directory, cstr_remastered_inbox_relative),
                match_code,
                query_folded,
                brain,
                collector
            );
        }
        return;
    }
    if (type_set.has(cstr_object_task)) {
        collect_directory_object_hits(
            list_classic_task_directory_list(personal_directory, brain),
            cstr_object_task,
            cstr_task_artifact_name_list,
            match_code,
            query_folded,
            brain,
            collector
        );
    }
    if (type_set.has(cstr_object_project)) {
        collect_directory_object_hits(
            list_classic_project_directory_list(personal_directory, brain),
            cstr_object_project,
            cstr_project_artifact_name_list,
            match_code,
            query_folded,
            brain,
            collector
        );
    }
    if (type_set.has(cstr_object_letter)) {
        collect_letter_hits(
            path.join(personal_directory, cstr_classic_inbox_dirname),
            match_code,
            query_folded,
            brain,
            collector
        );
    }
}

function object_rank(object_code) {
    if (object_code === cstr_object_task) {
        return cn_object_rank_task;
    }
    if (object_code === cstr_object_project) {
        return cn_object_rank_project;
    }
    if (object_code === cstr_object_meeting) {
        return cn_object_rank_meeting;
    }
    return cn_object_rank_letter;
}

function sort_hit_list(hit_list) {
    hit_list.sort(function (left, right) {
        const rank_delta = object_rank(left.object_code) - object_rank(right.object_code);
        if (rank_delta !== 0) {
            return rank_delta;
        }
        if (left.target_path < right.target_path) {
            return -1;
        }
        if (left.target_path > right.target_path) {
            return 1;
        }
        return 0;
    });
}

function is_allowed_object_code(type_code) {
    if (type_code === cstr_object_task || type_code === cstr_object_project) {
        return true;
    }
    if (type_code === cstr_object_meeting || type_code === cstr_object_letter) {
        return true;
    }
    return false;
}

function is_valid_type_code_list(type_code_list) {
    if (!Array.isArray(type_code_list) || type_code_list.length === 0) {
        return false;
    }
    for (const type_code of type_code_list) {
        if (!is_allowed_object_code(type_code)) {
            return false;
        }
    }
    return true;
}

function make_result(is_idle, message, edition, hit_list) {
    return {
        is_idle: is_idle,
        message: message,
        edition: edition,
        hit_list: hit_list
    };
}

function search_hit_list(brain, author_key, trimmed_query, type_code_list, scope_code, match_code) {
    const query_folded = ascii_lower(trimmed_query);
    const type_set = new Set(type_code_list);
    const collector = make_hit_collector(brain);
    if (type_set.has(cstr_object_task) || type_set.has(cstr_object_project) || type_set.has(cstr_object_letter)) {
        for (const personal_directory of list_scope_directory_list(brain, author_key, scope_code)) {
            collect_personal_hits(brain, personal_directory, type_set, match_code, query_folded, collector);
        }
    }
    if (type_set.has(cstr_object_meeting)) {
        walk_meeting_directory(meeting_root_for(brain), 0, match_code, query_folded, brain, collector);
    }
    sort_hit_list(collector.hit_list);
    return collector.hit_list;
}

function find_brain_search_hit_list(request) {
    if (!is_plain_object(request)) {
        return make_result(false, cstr_message_bad_search, "", []);
    }
    const workspace_folder_list = Array.isArray(request.workspace_folder_list) ? request.workspace_folder_list : [];
    const brain = choose_first_brain(workspace_folder_list);
    if (brain === null) {
        return make_result(false, cstr_message_no_brain, "", []);
    }
    const scope_ok = request.scope_code === cstr_scope_mine || request.scope_code === cstr_scope_everyone;
    const match_ok = request.match_code === cstr_match_title || request.match_code === cstr_match_body;
    if (!is_valid_type_code_list(request.type_code_list) || !scope_ok || !match_ok || typeof request.query_text !== "string") {
        return make_result(false, cstr_message_bad_search, brain.edition, []);
    }
    const trimmed_query = request.query_text.trim();
    if (trimmed_query.length === 0 || !query_has_token(ascii_lower(trimmed_query))) {
        return make_result(true, "", brain.edition, []);
    }
    const author_key = resolve_author_key(brain, request.author_key);
    if (author_key === null) {
        return make_result(false, cstr_message_no_account, brain.edition, []);
    }
    return make_result(
        false,
        "",
        brain.edition,
        search_hit_list(brain, author_key, trimmed_query, request.type_code_list, request.scope_code, request.match_code)
    );
}

module.exports = {
    find_brain_search_hit_list: (request) => scoped.withRoot(request?.workspace_folder_list?.[0], () => find_brain_search_hit_list(request))
};
