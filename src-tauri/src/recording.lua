-- Loaded into each mpv window LubaTV opens.
--
-- When a live stream drops, mpv opens it again and would start the recording's file over,
-- losing what it had. This gives each later part a name of its own: "News.mp4", then
-- "News (2).mp4".

local utils = require("mp.utils")

-- The files this window has recorded to.
local recorded = {}

local function next_part(path)
    local base, extension = path:match("^(.*)(%.[^./\\]*)$")
    if not base then
        base, extension = path, ""
    end
    local part = 2
    local name
    repeat
        name = string.format("%s (%d)%s", base, part, extension)
        part = part + 1
    until not recorded[name] and not utils.file_info(name)
    return name
end

-- Runs before each file opens, with its own options already set.
mp.add_hook("on_load", 50, function()
    local path = mp.get_property("stream-record", "")
    if path == "" then
        return
    end
    -- A stream that didn't open left no file, so its name is still free. The file's size
    -- says nothing: mpv may not have written the end of the last part yet.
    if recorded[path] and utils.file_info(path) then
        path = next_part(path)
        mp.set_property("file-local-options/stream-record", path)
    end
    recorded[path] = true
end)
