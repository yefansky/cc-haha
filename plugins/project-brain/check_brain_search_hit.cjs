"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const search_hit = require("./find_brain_search_hit.cjs");

function check(condition, message) {
    if (!condition) {
        throw new Error(message);
    }
}

function write_text(file_path, text) {
    fs.mkdirSync(path.dirname(file_path), { recursive: true });
    fs.writeFileSync(file_path, text, "utf8");
}

function make_directory(directory_path) {
    fs.mkdirSync(directory_path, { recursive: true });
}

function describe_hits(result) {
    if (!result || !Array.isArray(result.hit_list)) {
        return String(result && result.message);
    }
    return result.hit_list.map(function (hit) {
        return hit.object_code + ":" + hit.name;
    }).join(", ");
}

function find_named_hit(result, name) {
    for (const hit of result.hit_list) {
        if (hit.name === name) {
            return hit;
        }
    }
    return null;
}

function check_result_shape(result) {
    check(result !== null && typeof result === "object", "返回值应是对象");
    check(typeof result.is_idle === "boolean", "is_idle 应是布尔");
    check(typeof result.message === "string", "message 应是字符串");
    check(typeof result.edition === "string", "edition 应是字符串");
    check(Array.isArray(result.hit_list), "hit_list 应是数组");
    check(Object.keys(result).length === 4, "返回值应只有 is_idle、message、edition、hit_list");
}

function check_hit_shape(hit, object_code, target_path) {
    check(hit !== null, "缺少命中 " + path.basename(target_path));
    check(hit.object_code === object_code, hit.name + " 的 object_code 应为 " + object_code + "，实际 " + hit.object_code);
    check(hit.target_path === path.resolve(target_path), hit.name + " 的路径不对，实际 " + hit.target_path);
    check(hit.name === path.basename(target_path), "name 应是 basename，实际 " + hit.name);
    check(Object.keys(hit).length === 3, "命中应只有 target_path、object_code、name");
}

function search_at(workspace_folder_list, fields) {
    return search_hit.find_brain_search_hit_list({
        workspace_folder_list: workspace_folder_list,
        author_key: fields.author_key,
        query_text: fields.query_text,
        type_code_list: fields.type_code_list,
        scope_code: fields.scope_code,
        match_code: fields.match_code
    });
}

function search_one(root, fields) {
    return search_at([root], fields);
}

function check_classic_fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-brain-search-classic-"));
    try {
        const brain = path.join(root, "项目大脑");
        const personal = path.join(brain, "用户", "tester");
        const other_personal = path.join(brain, "用户", "otheruser");
        const daily_task = path.join(personal, "tasks", "DailyAlphaSearch");
        const unrelated_task = path.join(personal, "tasks", "UnrelatedTask");
        const body_task = path.join(personal, "tasks", "PlainTask");
        const named_only_task = path.join(personal, "tasks", "NameHasBodyNeedle");
        const exact_task = path.join(personal, "tasks", "ExactCapTask");
        const big_task = path.join(personal, "tasks", "BigCapTask");
        const nul_early_task = path.join(personal, "tasks", "NulEarlyTask");
        const nul_late_task = path.join(personal, "tasks", "NulLateTask");
        const sort_task = path.join(personal, "tasks", "SortTokenTask");
        const combo_task = path.join(personal, "tasks", "策划编辑器监控");
        const plan_only_task = path.join(personal, "tasks", "策划编辑器");
        const watch_only_task = path.join(personal, "tasks", "监控日报");
        const project_directory = path.join(personal, "mission", "ProjectAlphaSearch");
        const child_task = path.join(project_directory, "tasks", "ChildAlphaSearch");
        const sort_project = path.join(personal, "mission", "SortTokenProject");
        const fake_project = path.join(personal, "mission", "tasks", "FakeProject");
        const loose_file = path.join(personal, "mission", "LooseFile.txt");
        const other_task = path.join(other_personal, "tasks", "OtherUserTask");
        const hidden_task = path.join(brain, "用户", ".ghost", "tasks", "GhostTask");
        const relation_task = path.join(brain, "用户", "用户关系网络", "tasks", "RelationTask");
        const letter_file = path.join(personal, "收件", "LetterAlpha.md");
        const letter_directory = path.join(personal, "收件", "LetterDir");
        const letter_inner = path.join(letter_directory, "InnerNote.md");
        const letter_too_deep = path.join(letter_directory, "nested", "too-deep.txt");
        const letter_no_ext = path.join(personal, "收件", "NoExtLetter");
        const letter_upper = path.join(personal, "收件", "Upper.TXT");
        const letter_png = path.join(personal, "收件", "TitleImage.png");
        const letter_outbox = path.join(personal, "收件", "发件");
        const sort_letter = path.join(personal, "收件", "SortTokenLetter.txt");
        const meeting_file = path.join(brain, "docs", "meeting", "WeeklyMeet.md");
        const meeting_raw = path.join(brain, "docs", "meeting", "原始记录", "WeeklyMeet.md");
        const meeting_deep = path.join(brain, "docs", "meeting", "l1", "l2", "l3", "DeepOk.md");
        const meeting_too_far = path.join(brain, "docs", "meeting", "l1", "l2", "l3", "l4", "DeepTooFar.md");
        const meeting_dir_name = path.join(brain, "docs", "meeting", "MeetBodyNeedle");
        const sort_meeting = path.join(brain, "docs", "meeting", "SortTokenMeet.md");

        write_text(path.join(brain, "启动.md"), "# 启动\n");
        write_text(path.join(root, "work_state.json"), JSON.stringify({ author: "tester" }));
        make_directory(daily_task);
        write_text(path.join(unrelated_task, "process.md"), "这段只在正文里出现 AlphaSearch，标题不该命中。\n");
        write_text(path.join(body_task, "process.md"), "see BodyNeedle in process\n");
        write_text(path.join(body_task, "design.md"), "see BodyNeedle in design\n");
        write_text(path.join(body_task, "任务范围.md"), "see BodyNeedle in scope\n");
        write_text(path.join(body_task, "extra.md"), "see BodyNeedle but this file is not an artifact\n");
        write_text(path.join(named_only_task, "process.md"), "unrelated body\n");
        write_text(path.join(named_only_task, "design.md"), "still unrelated\n");
        const exact_buffer = Buffer.alloc(1048576, 0x62);
        Buffer.from("ExactCapNeedle", "utf8").copy(exact_buffer, 0);
        fs.mkdirSync(exact_task, { recursive: true });
        fs.writeFileSync(path.join(exact_task, "process.md"), exact_buffer);
        const big_buffer = Buffer.alloc(1048577, 0x61);
        Buffer.from("SizeCapNeedle", "utf8").copy(big_buffer, 0);
        fs.mkdirSync(big_task, { recursive: true });
        fs.writeFileSync(path.join(big_task, "process.md"), big_buffer);
        const early_buffer = Buffer.alloc(64, 0x64);
        Buffer.from("NulEarlyNeedle", "utf8").copy(early_buffer, 0);
        early_buffer[40] = 0;
        fs.mkdirSync(nul_early_task, { recursive: true });
        fs.writeFileSync(path.join(nul_early_task, "process.md"), early_buffer);
        const late_buffer = Buffer.alloc(1030, 0x63);
        Buffer.from("NulLateNeedle", "utf8").copy(late_buffer, 0);
        late_buffer[1024] = 0;
        fs.mkdirSync(nul_late_task, { recursive: true });
        fs.writeFileSync(path.join(nul_late_task, "process.md"), late_buffer);
        make_directory(sort_task);
        make_directory(combo_task);
        write_text(path.join(combo_task, "process.md"), "正文里写策划编辑器监控的说明\n");
        make_directory(plan_only_task);
        write_text(path.join(plan_only_task, "process.md"), "只有策划没有后半\n");
        make_directory(watch_only_task);
        make_directory(project_directory);
        write_text(path.join(project_directory, "使命章程.md"), "charter CharterNeedle\n");
        write_text(path.join(project_directory, "成功标准.md"), "standard CharterNeedle\n");
        write_text(path.join(project_directory, "notes.md"), "notes CharterNeedle should not hit\n");
        make_directory(child_task);
        make_directory(sort_project);
        make_directory(fake_project);
        write_text(loose_file, "not a project\n");
        make_directory(other_task);
        make_directory(hidden_task);
        make_directory(relation_task);
        write_text(letter_file, "letter file\n");
        write_text(letter_inner, "InnerBodyNeedle inside one level\n");
        write_text(letter_too_deep, "DeepLetterBody should stay hidden\n");
        write_text(letter_no_ext, "NoExtNeedle in a file without extension\n");
        write_text(letter_upper, "UpperTxtNeedle\n");
        write_text(letter_png, "PngBodyNeedle\n");
        make_directory(letter_outbox);
        write_text(path.join(letter_outbox, "secret.md"), "OutboxNeedle\n");
        write_text(sort_letter, "sort letter\n");
        write_text(meeting_file, "MeetBodyNeedle in the weekly file\n");
        write_text(meeting_raw, "MeetBodyNeedle inside raw records\n");
        write_text(meeting_deep, "deep meeting title\n");
        write_text(meeting_too_far, "MeetBodyNeedle too deep\n");
        make_directory(meeting_dir_name);
        write_text(sort_meeting, "sort meeting\n");

        const task_title = search_one(root, {
            author_key: "tester",
            query_text: "alphaSearch",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check_result_shape(task_title);
        check(task_title.is_idle === false && task_title.message === "" && task_title.edition === "classic", "任务标题搜索应返回经典版且无消息：" + task_title.message);
        check(task_title.hit_list.length === 2, "任务标题应命中日常任务和使命子任务，实际 " + describe_hits(task_title));
        check_hit_shape(task_title.hit_list[0], "task", child_task);
        check_hit_shape(task_title.hit_list[1], "task", daily_task);
        check(find_named_hit(task_title, "ProjectAlphaSearch") === null, "任务搜索不该命中项目目录");
        check(find_named_hit(task_title, "process.md") === null, "标题搜索不该命中只出现在 process.md 里的文字");

        const task_full_path = search_one(root, {
            author_key: "tester",
            query_text: "ProjectAlphaSearch",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check(task_full_path.hit_list.length === 0, "标题只比最后一级名字，子任务路径里的项目名不该命中：" + describe_hits(task_full_path));

        const project_title = search_one(root, {
            author_key: "tester",
            query_text: "ProjectAlphaSearch",
            type_code_list: ["project"],
            scope_code: "mine",
            match_code: "title"
        });
        check(project_title.hit_list.length === 1, "项目标题应只命中使命目录，实际 " + describe_hits(project_title));
        check_hit_shape(project_title.hit_list[0], "project", project_directory);
        check(find_named_hit(project_title, "ChildAlphaSearch") === null, "项目搜索不该命中子任务");

        const fake_project_title = search_one(root, {
            author_key: "tester",
            query_text: "FakeProject",
            type_code_list: ["project"],
            scope_code: "mine",
            match_code: "title"
        });
        check(fake_project_title.hit_list.length === 0, "mission 下名为 tasks 的目录不是项目");
        const loose_project = search_one(root, {
            author_key: "tester",
            query_text: "LooseFile",
            type_code_list: ["project"],
            scope_code: "mine",
            match_code: "title"
        });
        check(loose_project.hit_list.length === 0, "使命目录里的文件不是项目");

        const letter_title = search_one(root, {
            author_key: "tester",
            query_text: "LetterAlpha",
            type_code_list: ["letter"],
            scope_code: "mine",
            match_code: "title"
        });
        check(letter_title.hit_list.length === 1, "信件标题应命中收件文件，实际 " + describe_hits(letter_title));
        check_hit_shape(letter_title.hit_list[0], "letter", letter_file);
        const letter_dir_title = search_one(root, {
            author_key: "tester",
            query_text: "LetterDir",
            type_code_list: ["letter"],
            scope_code: "mine",
            match_code: "title"
        });
        check_hit_shape(letter_dir_title.hit_list[0], "letter", letter_directory);
        check(letter_dir_title.hit_list.length === 1, "信件标题只看收件下一层");
        const inner_title = search_one(root, {
            author_key: "tester",
            query_text: "InnerNote",
            type_code_list: ["letter"],
            scope_code: "mine",
            match_code: "title"
        });
        check(inner_title.hit_list.length === 0, "信件标题不该命中目录里面的文件名");

        const meeting_title = search_one(root, {
            author_key: "tester",
            query_text: "WeeklyMeet",
            type_code_list: ["meeting"],
            scope_code: "mine",
            match_code: "title"
        });
        check(meeting_title.hit_list.length === 1, "会议标题应命中会议根下的文件，且跳过原始记录，实际 " + describe_hits(meeting_title));
        check_hit_shape(meeting_title.hit_list[0], "meeting", meeting_file);
        check(meeting_title.hit_list[0].target_path.indexOf("原始记录") === -1, "原始记录里的同名文件不该命中");
        const meeting_dir_title = search_one(root, {
            author_key: "tester",
            query_text: "MeetBodyNeedle",
            type_code_list: ["meeting"],
            scope_code: "mine",
            match_code: "title"
        });
        check(meeting_dir_title.hit_list.length === 0, "会议标题不该命中目录名，实际 " + describe_hits(meeting_dir_title));
        const deep_title = search_one(root, {
            author_key: "tester",
            query_text: "DeepOk",
            type_code_list: ["meeting"],
            scope_code: "mine",
            match_code: "title"
        });
        check_hit_shape(deep_title.hit_list[0], "meeting", meeting_deep);
        const too_far_title = search_one(root, {
            author_key: "tester",
            query_text: "DeepTooFar",
            type_code_list: ["meeting"],
            scope_code: "mine",
            match_code: "title"
        });
        check(too_far_title.hit_list.length === 0, "会议遍历深度超过 4 不该命中");

        const everyone = search_one(root, {
            author_key: "tester",
            query_text: "OtherUserTask",
            type_code_list: ["task"],
            scope_code: "everyone",
            match_code: "title"
        });
        check(everyone.hit_list.length === 1, "everyone 应看到其他用户的任务，实际 " + describe_hits(everyone));
        check_hit_shape(everyone.hit_list[0], "task", other_task);
        const mine_other = search_one(root, {
            author_key: "tester",
            query_text: "OtherUserTask",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check(mine_other.hit_list.length === 0, "mine 不该看到其他用户的任务");
        const hidden = search_one(root, {
            author_key: "tester",
            query_text: "GhostTask",
            type_code_list: ["task"],
            scope_code: "everyone",
            match_code: "title"
        });
        check(hidden.hit_list.length === 0, "以点开头的用户目录应跳过");
        const relation = search_one(root, {
            author_key: "tester",
            query_text: "RelationTask",
            type_code_list: ["task"],
            scope_code: "everyone",
            match_code: "title"
        });
        check(relation.hit_list.length === 0, "用户关系网络不是个人目录");

        const meeting_as_other = search_one(root, {
            author_key: "otheruser",
            query_text: "WeeklyMeet",
            type_code_list: ["meeting"],
            scope_code: "mine",
            match_code: "title"
        });
        check_hit_shape(meeting_as_other.hit_list[0], "meeting", meeting_file);
        check(meeting_as_other.hit_list.length === 1, "mine 时会议仍用会议根，不缩到个人目录");
        const meeting_missing_user = search_one(root, {
            author_key: "nobody",
            query_text: "WeeklyMeet",
            type_code_list: ["meeting"],
            scope_code: "mine",
            match_code: "title"
        });
        check(meeting_missing_user.hit_list.length === 1 && meeting_missing_user.message === "", "个人目录不存在时会议搜索仍应命中");

        const body_hit = search_one(root, {
            author_key: "tester",
            query_text: "BodyNeedle",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "body"
        });
        check(body_hit.hit_list.length === 3, "正文应命中任务根上的三份产物，实际 " + describe_hits(body_hit));
        check_hit_shape(find_named_hit(body_hit, "process.md"), "task", path.join(body_task, "process.md"));
        check_hit_shape(find_named_hit(body_hit, "design.md"), "task", path.join(body_task, "design.md"));
        check_hit_shape(find_named_hit(body_hit, "任务范围.md"), "task", path.join(body_task, "任务范围.md"));
        check(find_named_hit(body_hit, "extra.md") === null, "任务正文不该读取产物名单以外的文件");
        check(find_named_hit(body_hit, "NameHasBodyNeedle") === null, "正文不该因为任务目录名命中");
        const name_only = search_one(root, {
            author_key: "tester",
            query_text: "NameHasBodyNeedle",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "body"
        });
        check(name_only.hit_list.length === 0, "任务名含查询词但产物正文没有时，正文模式不该命中");

        const project_body = search_one(root, {
            author_key: "tester",
            query_text: "CharterNeedle",
            type_code_list: ["project"],
            scope_code: "mine",
            match_code: "body"
        });
        check(project_body.hit_list.length === 2, "项目正文只应命中章程和成功标准，实际 " + describe_hits(project_body));
        check(find_named_hit(project_body, "notes.md") === null, "项目根上的其他文件不是正文产物");
        check(find_named_hit(project_body, "ProjectAlphaSearch") === null, "项目正文不该命中目录名");

        const letter_body = search_one(root, {
            author_key: "tester",
            query_text: "InnerBodyNeedle",
            type_code_list: ["letter"],
            scope_code: "mine",
            match_code: "body"
        });
        check_hit_shape(letter_body.hit_list[0], "letter", letter_inner);
        check(letter_body.hit_list.length === 1, "信件目录只读下一层正文");
        const letter_deep_body = search_one(root, {
            author_key: "tester",
            query_text: "DeepLetterBody",
            type_code_list: ["letter"],
            scope_code: "mine",
            match_code: "body"
        });
        check(letter_deep_body.hit_list.length === 0, "信件目录不该再往下读");
        const no_ext_body = search_one(root, {
            author_key: "tester",
            query_text: "NoExtNeedle",
            type_code_list: ["letter"],
            scope_code: "mine",
            match_code: "body"
        });
        check_hit_shape(no_ext_body.hit_list[0], "letter", letter_no_ext);
        const upper_body = search_one(root, {
            author_key: "tester",
            query_text: "UpperTxtNeedle",
            type_code_list: ["letter"],
            scope_code: "mine",
            match_code: "body"
        });
        check_hit_shape(upper_body.hit_list[0], "letter", letter_upper);
        const png_body = search_one(root, {
            author_key: "tester",
            query_text: "PngBodyNeedle",
            type_code_list: ["letter"],
            scope_code: "mine",
            match_code: "body"
        });
        check(png_body.hit_list.length === 0, "非 md、txt、无扩展名的信件不读正文");
        const outbox_body = search_one(root, {
            author_key: "tester",
            query_text: "OutboxNeedle",
            type_code_list: ["letter"],
            scope_code: "mine",
            match_code: "body"
        });
        check(outbox_body.hit_list.length === 0, "发件应跳过");

        const meeting_body = search_one(root, {
            author_key: "tester",
            query_text: "MeetBodyNeedle",
            type_code_list: ["meeting"],
            scope_code: "mine",
            match_code: "body"
        });
        check(meeting_body.hit_list.length === 1, "会议正文应只命中深度内的文件，实际 " + describe_hits(meeting_body));
        check_hit_shape(meeting_body.hit_list[0], "meeting", meeting_file);
        check(find_named_hit(meeting_body, "MeetBodyNeedle") === null, "会议正文不该命中目录名");

        const exact_body = search_one(root, {
            author_key: "tester",
            query_text: "ExactCapNeedle",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "body"
        });
        check_hit_shape(exact_body.hit_list[0], "task", path.join(exact_task, "process.md"));
        const big_body = search_one(root, {
            author_key: "tester",
            query_text: "SizeCapNeedle",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "body"
        });
        check(big_body.hit_list.length === 0, "超过 1048576 字节的文件不该成为正文命中");
        const early_body = search_one(root, {
            author_key: "tester",
            query_text: "NulEarlyNeedle",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "body"
        });
        check(early_body.hit_list.length === 0, "前 1024 字节含 NUL 的文件不该成为正文命中");
        const late_body = search_one(root, {
            author_key: "tester",
            query_text: "NulLateNeedle",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "body"
        });
        check_hit_shape(late_body.hit_list[0], "task", path.join(nul_late_task, "process.md"));

        const sorted = search_one(root, {
            author_key: "tester",
            query_text: "SortToken",
            type_code_list: ["letter", "meeting", "project", "task"],
            scope_code: "mine",
            match_code: "title"
        });
        check(sorted.hit_list.map(function (hit) { return hit.object_code; }).join(",") === "task,project,meeting,letter", "应按任务、项目、会议、信件排序，实际 " + describe_hits(sorted));
        check(sorted.hit_list.map(function (hit) { return hit.name; }).join(",") === "SortTokenTask,SortTokenProject,SortTokenMeet.md,SortTokenLetter.txt", "同一类内部应按路径排序，实际 " + describe_hits(sorted));

        const idle = search_one(root, {
            author_key: "tester",
            query_text: "   ",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check(idle.is_idle === true && idle.message === "" && idle.edition === "classic" && idle.hit_list.length === 0, "空查询应空闲且不返回命中");
        const bare_minus = search_one(root, {
            author_key: "tester",
            query_text: "-",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check(bare_minus.is_idle === true && bare_minus.hit_list.length === 0, "只有减号应视为没输入");
        const combo_title = search_one(root, {
            author_key: "tester",
            query_text: "策划 监控",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check_hit_shape(find_named_hit(combo_title, "策划编辑器监控"), "task", combo_task);
        check(find_named_hit(combo_title, "策划编辑器") === null, "缺一个词的目录不该命中");
        check(find_named_hit(combo_title, "监控日报") === null, "只有后一个词的目录不该命中");
        const combo_reversed = search_one(root, {
            author_key: "tester",
            query_text: "监控 策划",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check_hit_shape(find_named_hit(combo_reversed, "策划编辑器监控"), "task", combo_task);
        const combo_excluded = search_one(root, {
            author_key: "tester",
            query_text: "策划 -监控",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check_hit_shape(find_named_hit(combo_excluded, "策划编辑器"), "task", plan_only_task);
        check(find_named_hit(combo_excluded, "策划编辑器监控") === null, "减号词出现时不该命中");
        const combo_body = search_one(root, {
            author_key: "tester",
            query_text: "策划 监控",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "body"
        });
        check_hit_shape(find_named_hit(combo_body, "process.md"), "task", path.join(combo_task, "process.md"));
        const plan_only_body = path.join(plan_only_task, "process.md");
        let plan_only_body_hit = false;
        for (const hit of combo_body.hit_list) {
            if (hit.target_path === plan_only_body) {
                plan_only_body_hit = true;
            }
        }
        check(plan_only_body_hit === false, "正文缺一个词不该命中");
        const from_state = search_one(root, {
            author_key: "..",
            query_text: "alphaSearch",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check(from_state.hit_list.length === 2, "不安全的 author_key 应回退到 work_state，实际 " + from_state.message + " " + describe_hits(from_state));
        const bad_type = search_one(root, {
            author_key: "tester",
            query_text: "alphaSearch",
            type_code_list: ["task", "nope"],
            scope_code: "mine",
            match_code: "title"
        });
        check(bad_type.is_idle === false && bad_type.message === "搜索条件不对。" && bad_type.edition === "classic" && bad_type.hit_list.length === 0, "非法类型应返回搜索条件不对");
        const bad_scope = search_one(root, {
            author_key: "tester",
            query_text: "alphaSearch",
            type_code_list: ["task"],
            scope_code: "Mine",
            match_code: "title"
        });
        check(bad_scope.message === "搜索条件不对。", "scope 必须是 mine 或 everyone");
        const bad_match = search_one(root, {
            author_key: "tester",
            query_text: "alphaSearch",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "Title"
        });
        check(bad_match.message === "搜索条件不对。", "match 必须是 title 或 body");
        const empty_type = search_one(root, {
            author_key: "tester",
            query_text: "alphaSearch",
            type_code_list: [],
            scope_code: "mine",
            match_code: "title"
        });
        check(empty_type.message === "搜索条件不对。", "类型列表不能是空的");
        const none = search_one(root, {
            author_key: "tester",
            query_text: "definitely-missing",
            type_code_list: ["task", "project", "meeting", "letter"],
            scope_code: "everyone",
            match_code: "title"
        });
        check(none.is_idle === false && none.message === "" && none.hit_list.length === 0, "没有命中时消息应为空且不是空闲");
        console.log("classic search fixture ok");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

function check_author_resolution() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-brain-search-author-"));
    try {
        const brain = path.join(root, "项目大脑");
        const brain_task = path.join(brain, "用户", "from-brain", "tasks", "BrainAuthorTask");
        const repo_task = path.join(brain, "用户", "from-repo", "tasks", "RepoAuthorTask");
        write_text(path.join(brain, "启动.md"), "# 启动\n");
        make_directory(brain_task);
        make_directory(repo_task);
        write_text(path.join(root, "work_state.json"), JSON.stringify({ author: "from-repo" }));
        const from_repo = search_one(root, {
            query_text: "RepoAuthorTask",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check_hit_shape(from_repo.hit_list[0], "task", repo_task);
        const not_brain_yet = search_one(root, {
            query_text: "BrainAuthorTask",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check(not_brain_yet.hit_list.length === 0, "只有仓库根 work_state 时不该用大脑里还没写的账号");
        write_text(path.join(brain, "work_state.json"), JSON.stringify({ author: "from-brain" }));
        const from_brain = search_one(root, {
            query_text: "BrainAuthorTask",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check_hit_shape(from_brain.hit_list[0], "task", brain_task);
        const key_wins = search_one(root, {
            author_key: "from-repo",
            query_text: "RepoAuthorTask",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check_hit_shape(key_wins.hit_list[0], "task", repo_task);
        write_text(path.join(brain, "work_state.json"), JSON.stringify({ author: "../x", user_id: "from-brain" }));
        const from_user_id = search_one(root, {
            query_text: "BrainAuthorTask",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check_hit_shape(from_user_id.hit_list[0], "task", brain_task);
        fs.unlinkSync(path.join(brain, "work_state.json"));
        fs.unlinkSync(path.join(root, "work_state.json"));
        const missing = search_one(root, {
            query_text: "BrainAuthorTask",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check(missing.is_idle === false && missing.message === "没有找到当前账号。" && missing.edition === "classic" && missing.hit_list.length === 0, "没有账号时应返回指定消息，实际 " + missing.message);
        const idle_without_account = search_one(root, {
            query_text: " ",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check(idle_without_account.is_idle === true && idle_without_account.edition === "classic", "空查询在找到大脑后应空闲，即使还没有账号");
        console.log("author resolution ok");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

function check_remastered_identity() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-brain-search-remastered-"));
    try {
        const brain = path.join(root, "项目大脑");
        const personal = path.join(brain, "用户", "测试用户");
        const wrong_personal = path.join(brain, "用户", "tester");
        const other_personal = path.join(brain, "用户", "别人");
        const daily_task = path.join(personal, "办公区", "日常任务", "RemDailyHit");
        const project_directory = path.join(personal, "办公区", "项目", "RemProjectHit");
        const child_task = path.join(project_directory, "子任务", "RemChildHit");
        const wrong_task = path.join(wrong_personal, "办公区", "日常任务", "WrongFolderHit");
        const other_task = path.join(other_personal, "办公区", "日常任务", "OtherRemTask");
        const letter_file = path.join(personal, "办公区", "信箱", "RemLetter.md");
        const wrong_letter = path.join(wrong_personal, "办公区", "信箱", "WrongLetter.md");
        const meeting_file = path.join(brain, "会议区", "RemMeet.md");
        const relation_task = path.join(brain, "用户", "用户关系网络", "办公区", "日常任务", "RelationRemTask");
        write_text(path.join(brain, "启动区", "启动.md"), "# 启动\n");
        write_text(path.join(brain, "work_state.json"), JSON.stringify({ author: "someone-else" }));
        write_text(path.join(brain, "用户", "用户关系网络", "用户身份表.json"), JSON.stringify({
            users: [{
                user_id: "id-ye",
                display_name: "展示名",
                folder_name: "测试用户",
                svn_author_aliases: ["tester"]
            }]
        }));
        make_directory(daily_task);
        make_directory(child_task);
        write_text(path.join(project_directory, "使命章程.md"), "remaster charter\n");
        make_directory(wrong_task);
        make_directory(other_task);
        write_text(letter_file, "remaster letter\n");
        write_text(wrong_letter, "wrong letter\n");
        write_text(meeting_file, "remaster meeting\n");
        make_directory(relation_task);

        function search_remastered(author_key, query_text, type_code_list, scope_code) {
            return search_one(root, {
                author_key: author_key,
                query_text: query_text,
                type_code_list: type_code_list,
                scope_code: scope_code,
                match_code: "title"
            });
        }

        const by_alias = search_remastered("tester", "RemDailyHit", ["task"], "mine");
        check(by_alias.edition === "remastered", "重制版 edition 应为 remastered，实际 " + by_alias.edition);
        check_hit_shape(by_alias.hit_list[0], "task", daily_task);
        check(by_alias.hit_list.length === 1, "tester 应映射到测试用户的日常任务，实际 " + describe_hits(by_alias));
        const by_user_id = search_remastered("id-ye", "RemDailyHit", ["task"], "mine");
        check_hit_shape(by_user_id.hit_list[0], "task", daily_task);
        const by_display = search_remastered("展示名", "RemDailyHit", ["task"], "mine");
        check_hit_shape(by_display.hit_list[0], "task", daily_task);
        const wrong_folder = search_remastered("tester", "WrongFolderHit", ["task"], "mine");
        check(wrong_folder.hit_list.length === 0, "mine 不该去搜账号同名目录，实际 " + describe_hits(wrong_folder));
        const child = search_remastered("tester", "RemChildHit", ["task"], "mine");
        check_hit_shape(child.hit_list[0], "task", child_task);
        const child_as_project = search_remastered("tester", "RemChildHit", ["project"], "mine");
        check(child_as_project.hit_list.length === 0, "子任务不是项目");
        const project = search_remastered("tester", "RemProjectHit", ["project"], "mine");
        check_hit_shape(project.hit_list[0], "project", project_directory);
        const letter = search_remastered("tester", "RemLetter", ["letter"], "mine");
        check_hit_shape(letter.hit_list[0], "letter", letter_file);
        const wrong_letter_hit = search_remastered("tester", "WrongLetter", ["letter"], "mine");
        check(wrong_letter_hit.hit_list.length === 0, "mine 不该搜到其他目录的信箱");
        const meeting = search_remastered("tester", "RemMeet", ["meeting"], "mine");
        check_hit_shape(meeting.hit_list[0], "meeting", meeting_file);
        const everyone = search_remastered("tester", "OtherRemTask", ["task"], "everyone");
        check_hit_shape(everyone.hit_list[0], "task", other_task);
        const mine_other = search_remastered("tester", "OtherRemTask", ["task"], "mine");
        check(mine_other.hit_list.length === 0, "重制版 mine 不该看到别人的任务");
        const relation = search_remastered("tester", "RelationRemTask", ["task"], "everyone");
        check(relation.hit_list.length === 0, "重制版 everyone 也应跳过用户关系网络");
        console.log("remastered identity ok");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

function check_brain_detection() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-brain-search-detect-"));
    try {
        const missing = search_one(root, {
            author_key: "tester",
            query_text: "anything",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check(missing.is_idle === false && missing.message === "没有找到项目大脑。" && missing.edition === "" && missing.hit_list.length === 0, "没有大脑时应返回指定消息，实际 " + missing.message);
        const not_object = search_hit.find_brain_search_hit_list(null);
        check(not_object.is_idle === false && not_object.message === "搜索条件不对。" && not_object.hit_list.length === 0, "非法入参应返回消息而不是抛错");

        const self_root = path.join(root, "self");
        const self_task = path.join(self_root, "用户", "tester", "tasks", "SelfRootTask");
        write_text(path.join(self_root, "启动.md"), "# 启动\n");
        make_directory(self_task);
        const self_found = search_one(self_root, {
            author_key: "tester",
            query_text: "SelfRootTask",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check(self_found.edition === "classic", "工作区本身是经典大脑");
        check_hit_shape(self_found.hit_list[0], "task", self_task);

        const first_root = path.join(root, "first");
        const second_root = path.join(root, "second");
        const first_task = path.join(first_root, "项目大脑", "用户", "tester", "tasks", "FirstBrainHit");
        const second_task = path.join(second_root, "项目大脑", "用户", "测试用户", "办公区", "日常任务", "SecondBrainHit");
        write_text(path.join(first_root, "项目大脑", "启动.md"), "# 启动\n");
        write_text(path.join(second_root, "项目大脑", "启动区", "启动.md"), "# 启动\n");
        make_directory(first_task);
        make_directory(second_task);
        const first_choice = search_at([first_root, second_root], {
            author_key: "tester",
            query_text: "SecondBrainHit",
            type_code_list: ["task"],
            scope_code: "everyone",
            match_code: "title"
        });
        check(first_choice.edition === "classic" && first_choice.hit_list.length === 0, "多个大脑时应使用先发现的那个");
        const first_hit = search_at([first_root, second_root], {
            author_key: "tester",
            query_text: "FirstBrainHit",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check_hit_shape(first_hit.hit_list[0], "task", first_task);
        const second_choice = search_at([second_root, first_root], {
            author_key: "tester",
            query_text: "SecondBrainHit",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check(second_choice.edition === "remastered", "先看到重制版大脑时 edition 应为 remastered");
        check(second_choice.hit_list.length === 0, "没有身份表时应回退到账号名目录，而不是测试用户");

        const tie_root = path.join(root, "tie");
        const tie_brain = path.join(tie_root, "项目大脑");
        write_text(path.join(tie_brain, "启动.md"), "# 启动\n");
        write_text(path.join(tie_brain, "启动区", "启动.md"), "# 启动\n");
        const tie_classic = search_one(tie_root, {
            author_key: "tester",
            query_text: " ",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check(tie_classic.edition === "classic", "两份启动说明都在且没有会议目录时视为经典版");
        write_text(path.join(tie_brain, "会议区", "note.md"), "note\n");
        const tie_remastered = search_one(tie_root, {
            author_key: "tester",
            query_text: " ",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check(tie_remastered.edition === "remastered", "只有会议区时应视为重制版");
        write_text(path.join(tie_brain, "docs", "meeting", "note.md"), "note\n");
        const tie_classic_again = search_one(tie_root, {
            author_key: "tester",
            query_text: " ",
            type_code_list: ["task"],
            scope_code: "mine",
            match_code: "title"
        });
        check(tie_classic_again.edition === "classic", "docs/meeting 存在时应优先经典版");
        console.log("brain detection ok");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

function main() {
    check_classic_fixture();
    check_author_resolution();
    check_remastered_identity();
    check_brain_detection();
    console.log("check_brain_search_hit ok");
}

main();
