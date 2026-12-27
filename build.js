const fs = require("fs");

fs.mkdirSync("dist", { recursive: true });
fs.copyFileSync("style.css", "dist/style.css");

const raw = fs.readFileSync("./template.html", "utf-8");
// A formatter once rewrote the slot as {{ body }}, and replace() then built pages with no body.
// status.ts reads the stamp from this exact meta tag.
for (
  const slot of [
    "{{body}}",
    '<meta name="built" content="{{built}}" />',
    "<title>{{title}}</title>",
    'href="https://blogs.hn{{path}}"',
  ]
) {
  const n = raw.split(slot).length - 1;
  if (n !== 1) {
    throw new Error(
      `build.js: expected template.html to hold exactly one ${slot} slot. Received ${n}. Fix: restore ${slot} in template.html, and keep the file out of deno fmt.`,
    );
  }
}
// status.ts reads this stamp to tell whether pc's blogs-deploy timer still runs.
const template = raw.replace("{{built}}", new Date().toISOString());

const ESC = {
  "<": "&lt;",
  ">": "&gt;",
  "&": "&amp;",
  "'": "&apos;",
  '"': "&quot;",
};
const esc = (unsafe) => unsafe.replace(/[<>&'"]/g, (c) => ESC[c]);

const allBlogs = require("./blogs.json");
if (!Array.isArray(allBlogs)) {
  throw new Error(
    `build.js: expected blogs.json to hold an array, received ${typeof allBlogs}. Fix: restore blogs.json from main.`,
  );
}
allBlogs.forEach((blog, i) => {
  if (typeof blog !== "object" || blog === null || Array.isArray(blog)) {
    throw new Error(
      `build.js: expected blogs.json[${i}] to be an object, received ${
        JSON.stringify(blog)
      }. Fix: run refresh.ts --fmt and check the entry.`,
    );
  }
});

// The directory holds far more blogs than belong on one page. Show the best
// PAGE_SIZE of them; /all, blogs.json, and the OPML export hold the full list.
const PAGE_SIZE = 1000;
const STORIES_PER_BLOG = 3;
const YEAR = 31557600000;

// Years since the newest post. Null when there is no feed or no dated entries.
const idleYears = (blog) =>
  blog.active_at ? (Date.now() - Date.parse(blog.active_at)) / YEAR : null;

// To earn a spot a blog must be followable (a feed), demonstrably alive, and
// say something about itself. An untitled blog goes by its address. Anything that fails is still in blogs.json.
const qualifies = (blog) => {
  const idle = idleYears(blog);
  return (
    !!blog.url &&
    !!blog.feed &&
    idle !== null &&
    idle <= 2 &&
    ((blog.desc || "").length > 40 || (blog.hn || []).length > 0)
  );
};

const quality = (blog) => {
  const idle = idleYears(blog);
  const hn = blog.hn || [];
  const best = hn.reduce((m, h) => Math.max(m, h.points), 0);
  return (
    (idle < 0.25 ? 3 : idle < 1 ? 2 : 1) +
    Math.min(hn.length, 3) +
    (best >= 100 ? 2 : best >= 30 ? 1 : 0) +
    ((blog.desc || "").length > 40) +
    !!blog.about +
    !!blog.now +
    // Posts at least monthly.
    (blog.cadence !== undefined && blog.cadence <= 31)
  );
};

// Weighted sample without replacement (Efraimidis-Spirakis): a blog's chance
// of being drawn is proportional to its quality, so the page leans good
// without becoming the same thousand blogs every build. The site rebuilds every
// 2 hours, so the tail gets its turn.
const sample = (pool) => {
  const blogs = pool
    .map((blog) => ({
      blog,
      key: Math.random() ** (1 / quality(blog)),
    }))
    .sort((a, b) => b.key - a.key)
    .slice(0, PAGE_SIZE)
    .map((x) => x.blog);
  // Sampling leaves the list ordered by key, which tracks quality. Shuffle so
  // the page does not silently rank its own contents.
  for (let i = blogs.length; --i > 0;) {
    const j = Math.floor(Math.random() * (i + 1));
    [blogs[i], blogs[j]] = [blogs[j], blogs[i]];
  }
  return blogs;
};

const qualified = allBlogs.filter(qualifies);
if (qualified.length === 0) {
  throw new Error(
    `build.js: expected blogs on the front page, received 0 of ${allBlogs.length} in blogs.json. Fix: check qualifies(); a stale refresh ages every active_at past two years.`,
  );
}

// Each tag names a file under dist/c/, so it must be a plain slug.
const tags = new Map();
for (const blog of qualified) {
  if (blog.tags === undefined) continue;
  if (
    !Array.isArray(blog.tags) ||
    !blog.tags.every((t) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(t))
  ) {
    throw new Error(
      `build.js: expected ${blog.url} to have an array of lowercase-hyphen tags, received ${
        JSON.stringify(blog.tags)
      }. Fix: run refresh.ts --fmt, which drops malformed tags.`,
    );
  }
  for (const t of blog.tags) {
    if (!tags.has(t)) tags.set(t, []);
    tags.get(t).push(blog);
  }
}

// NFKD leaves these letters whole.
const FOLD = { ł: "l", ø: "o", đ: "d", ß: "ss", æ: "ae", œ: "oe", ı: "i" };
// "Zürich, CH" lives at /city/zurich-ch.
const slug = (city) =>
  city.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[łøđßæœı]/g, (c) => FOLD[c])
    .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
// NOTE: Cities whose names fold to one slug ("Belém, BR" and "Belem, BR") share one page under both names. Alternative: fail the build. One blog in a small town then stops every deploy.
const cities = new Map();
for (const blog of qualified) {
  if (blog.city === undefined) continue;
  const s = typeof blog.city === "string" ? slug(blog.city) : "";
  // "東京, JP" would fold to "jp" and share a page with every such city.
  if (!/-[a-z]{2}$/.test(s)) {
    throw new Error(
      `build.js: expected ${blog.url} to have a city in Latin letters, received ${
        JSON.stringify(blog.city)
      }. Fix: write the city in blogs.json as "City, CC".`,
    );
  }
  if (!cities.has(s)) cities.set(s, { names: new Set(), blogs: [] });
  cities.get(s).names.add(blog.city);
  cities.get(s).blogs.push(blog);
}
for (const c of cities.values()) c.name = [...c.names].sort().join(" / ");

// Every page lists every tag, busiest first, so a visitor moves between them without going back.
const nav = (current) =>
  tags.size === 0
    ? ""
    : `<nav class="small">${
      [...tags].sort((a, b) =>
        b[1].length - a[1].length || a[0].localeCompare(b[0])
      )
        .map(([t]) =>
          t === current ? `<strong>${t}</strong>` : `<a href="/c/${t}">${t}</a>`
        ).join("")
    }</nav>`;

// A city page names itself above its listing.
const heading = (name) =>
  `<nav class="small"><strong>${esc(name)}</strong></nav>`;

const card = (blog) => {
  let index = "";
  const link = blog.url
    .replace(/^https?:\/\//, "")
    .replace(/[^A-Za-z0-9]/g, (c) => `<wbr/>${esc(c)}`);
  index += `<div class="blog">`;
  index += `<h2><a href="${esc(blog.url)}">${link}</a></h2>`;
  const links = ["about", "now", "feed", "github", "bluesky", "x", "mastodon"]
    .map((k) => blog[k] && `<a href="${esc(blog[k])}">${k}</a>`)
    .concat(
      ...(blog.tags ?? []).map((t) => `<a href="/c/${t}">#${t}</a>`),
      blog.city &&
        `<a href="/city/${slug(blog.city)}">${esc(blog.city)}</a>`,
    )
    .filter((x) => x)
    .join(" • ");

  const title = blog.title ? `${esc(blog.title)} • ` : "";
  index += `<p><strong>${title}${links}</strong></p>`;
  if (blog.desc) index += `<p class="small"><em>${esc(blog.desc)}</em></p>`;
  if (blog.hn) {
    index += `<table>`;
    const stories = blog.hn
      .slice()
      .sort((a, b) => b.points - a.points)
      .slice(0, STORIES_PER_BLOG);
    for (const { id, comments, created_at, points, url, title } of stories) {
      index +=
        `<tr><td>${points}</td><td><a href="https://news.ycombinator.com/item?id=${
          esc(id)
        }">${comments}</a></td><td>${
          esc(created_at.slice(0, 4))
        }</td><td><a href="${esc(url)}">${esc(title)}</a></td></tr>`;
    }
    index += `</table>`;
  }
  index += `</div>`;
  return index;
};

const script = `
  <script>
    function shuffle () {
      const main = document.querySelector("main");
      const temp = main.cloneNode(true);
      for (let i = temp.children.length + 1; i--; )
        temp.appendChild(temp.children[Math.random() * i |0]);
      main.parentNode.replaceChild(temp, main);
    }
    document.getElementById('shuffle').style.display = 'initial';

    const openLinksInNewTab = window.location.search.substring(1).split("&").includes("newTab"); 
    const anchorTarget = openLinksInNewTab ? "_blank" : "_self";
    const links = document.getElementById("index").getElementsByTagName("a");
    for (let i = 0; i < links.length; i++) {
        links[i].target = anchorTarget;
    }
  </script>
`;

// Functions, because a string replacement reads $` and $& in blog titles as patterns.
// One pass, so a slot name in a blog's text stays as it is.
const render = (title, path, body) =>
  template.replace(
    /\{\{(title|path|body)\}\}/g,
    (_, slot) => ({ title: esc(title), path, body })[slot],
  );

// The script sits after main, because shuffle() reorders every child of main.
const listing = (title, path, head, pool) =>
  render(
    title,
    path,
    `${head}<main id="index">${
      sample(pool).map(card).join("")
    }</main>${script}`,
  );

fs.writeFileSync(
  "./dist/index.html",
  listing("blogs.hn", "/", nav(), qualified),
);

const address = (blog) =>
  blog.url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
// NOTE: /all is one line per blog, for the browser's find-in-page. Alternative: a search box. It needs JavaScript and an index.
fs.writeFileSync(
  "./dist/all.html",
  render(
    "All blogs - blogs.hn",
    "/all",
    `<main id="all"><ul class="small">${
      allBlogs
        .map((blog) => [address(blog), blog])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([a, blog]) =>
          `<li><a href="${esc(blog.url)}">${esc(a)}</a> ${
            esc(blog.title || "")
          }</li>`
        )
        .join("")
    }</ul></main>`,
  ),
);

// Without a 404.html, Cloudflare Pages answers every unknown address with the front page and status 200.
fs.writeFileSync(
  "./dist/404.html",
  render(
    "Not found - blogs.hn",
    "/404",
    `<main id="about"><div><h2>not found</h2><p>Try <a href="/">the front page</a>, <a href="/all">every blog</a>, or <a href="/city/">the cities</a>.</p></div></main>`,
  ),
);
// A tag or city that empties must lose its page.
for (const dir of ["dist/c", "dist/city"]) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir);
}
for (const [t, pool] of tags) {
  fs.writeFileSync(
    `./dist/c/${t}.html`,
    listing(`${t} blogs - blogs.hn`, `/c/${t}`, nav(t), pool),
  );
}
for (const [s, { name, blogs }] of cities) {
  fs.writeFileSync(
    `./dist/city/${s}.html`,
    listing(
      `Blogs in ${name} - blogs.hn`,
      `/city/${s}`,
      nav() + heading(name),
      blogs,
    ),
  );
}

// By country, then city. The country code ends each slug.
const country = ([s]) => s.slice(-2);
fs.writeFileSync(
  "./dist/city/index.html",
  render(
    "Cities - blogs.hn",
    "/city/",
    `<main id="all"><ul class="small">${
      [...cities]
        .sort((a, b) =>
          country(a).localeCompare(country(b)) || a[0].localeCompare(b[0])
        )
        .map(([s, { name, blogs }]) =>
          `<li><a href="/city/${s}">${esc(name)}</a> ${blogs.length}</li>`
        )
        .join("")
    }</ul></main>`,
  ),
);

const about = `
  <div>
    <h2>hello world,</h2>
    <p><a href="/">blogs.hn</a> is a directory of tech sites, primarily sourced from <a href="https://news.ycombinator.com">HackerNews</a>.</p>
    <p>To submit/update a blog, <a href="https://github.com/surprisetalk/blogs.hn/blob/main/blogs.json">edit blogs.json in a pull-request</a>.</p>
    <p>If you like sites with RSS feeds, consider checking out <a href="https://ooh.directory">ooh.directory</a>. If you don't have an RSS reader, I highly recommend <a href="https://reederapp.com">Reeder 5</a>.</p>
    <p>Cities come from GitHub profiles, <a href="https://nownownow.com">nownownow.com</a>, and <a href="https://www.geonames.org">GeoNames</a> (CC BY 4.0).</p>
    <p>You can import all the RSS feeds via <a href="/blogs.hn.opml" download>this OPML file</a>.</p>
    <p>And if you aren't already, <em>you should</em> <a href="https://www.benkuhn.net/writing/">write things on the internet</a>. All you need is <a href="https://github.com/surprisetalk/worstpress">worstpress</a> and some markdown files! You can <a href="mailto:hello@taylor.town">email me</a> if you need help getting started.</p>
    <p>Every blog is a window into a skull. Don't be afraid to ask questions and kindle friendships! Remember to be kind, courteous, and succinct.</p>
    <p>Thanks for stopping by.</p>
    <br/>
    <p style="padding-left: 1rem;">🐸 <a href="https://taylor.town"><strong>Taylor Troesh</strong></a></p>
  </div>
`;

fs.writeFileSync(
  "./dist/about.html",
  render("About - blogs.hn", "/about", `<main id="about">${about}</main>`),
);

fs.writeFileSync(
  "./dist/blogs.hn.opml",
  `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head>
    <title>blogs.hn</title>
  </head>
  <body>
${
    allBlogs
      .filter((blog) => blog.feed)
      .map((blog) => {
        const name = esc(blog.title || blog.url);
        return `<outline type="rss" text="${name}" title="${name}" htmlUrl="${
          esc(blog.url)
        }" xmlUrl="${esc(blog.feed)}" />`;
      })
      .join("\n")
  }
  </body>
</opml>`,
  "utf-8",
);

fs.writeFileSync(
  "./dist/_headers",
  ["/*.opml", "  Content-Type: text/xml"].join("\n"),
  "utf-8",
);
