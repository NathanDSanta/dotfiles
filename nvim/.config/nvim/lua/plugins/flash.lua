-- Jump anywhere on screen: press s, type a few letters of where you want
-- to go, then the label shown there. S selects a treesitter node (a
-- function, an argument...). Also works after an operator: ds<label>...
return {
    "folke/flash.nvim",
    event = "VeryLazy",
    opts = {},
    keys = {
        {
            "s",
            mode = { "n", "x", "o" },
            function()
                require("flash").jump()
            end,
            desc = "Flash jump",
        },
        {
            "S",
            mode = { "n", "o" },
            function()
                require("flash").treesitter()
            end,
            desc = "Flash treesitter select",
        },
        {
            "r",
            mode = "o",
            function()
                require("flash").remote()
            end,
            desc = "Flash remote",
        },
        {
            "R",
            mode = { "o", "x" },
            function()
                require("flash").treesitter_search()
            end,
            desc = "Flash treesitter search",
        },
        {
            "<c-s>",
            mode = "c",
            function()
                require("flash").toggle()
            end,
            desc = "Toggle Flash in / search",
        },
    },
}
