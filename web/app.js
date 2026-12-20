/* B站课程笔记 · 控制台前端（零依赖，纯 DOM） */
(function () {
  'use strict'

  var state = {
    intervalMs: 8000,
    engineOnline: false,
    liveTimer: null,
    busy: false,
    lastLogKey: '',
  }

  function $(id) { return document.getElementById(id) }

  function pad(n) { return n < 10 ? '0' + n : '' + n }

  function fmtTime(ts) {
    if (!ts) return '—'
    var d = new Date(ts)
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
  }

  function fmtShort(ts) {
    if (!ts) return '—'
    var d = new Date(ts)
    return pad(d.getHours()) + ':' + pad(d.getMinutes())
  }

  function fmtSize(bytes) {
    if (!bytes) return ''
    if (bytes > 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB'
    return Math.round(bytes / 1024) + ' KB'
  }

  function fileUrl(path) {
    return '/api/file?path=' + encodeURIComponent(path)
  }

  function toast(message, isError) {
    var node = $('toast')
    node.textContent = message
    node.className = 'toast show' + (isError ? ' err' : '')
    clearTimeout(toast.timer)
    toast.timer = setTimeout(function () { node.className = 'toast' }, 3800)
  }

  function getJson(path) {
    return fetch(path, { cache: 'no-store' }).then(function (r) { return r.json() })
  }

  function postJson(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r.json().then(function (data) {
        return { status: r.status, data: data }
      })
    })
  }

  // ---------- 渲染 ----------

  function renderEngine(engine) {
    state.engineOnline = !!engine.online
    var pill = $('enginePill')
    pill.className = 'engine ' + (engine.online ? 'on' : 'off')
    $('engineText').textContent = engine.online ? '总结引擎在线' : '引擎离线（DSH 未运行）'

    var config = engine.config || {}
    var seconds = Math.round((config.pollIntervalMs || 8000) / 1000)
    state.intervalMs = (config.pollIntervalMs || 8000)

    var range = $('intervalRange')
    if (document.activeElement !== range) range.value = String(Math.min(60, Math.max(2, seconds)))
    $('intervalOut').textContent = seconds + ' 秒'
    if (document.activeElement !== $('stableInput')) $('stableInput').value = String(config.stablePolls || 2)
    $('enabledToggle').checked = config.enabled !== false

    var controlsDisabled = !engine.online
    $('enabledToggle').disabled = controlsDisabled
    $('intervalRange').disabled = controlsDisabled
    $('stableInput').disabled = controlsDisabled
    $('scanBtn').disabled = controlsDisabled || state.busy

    var line = engine.online
      ? '定时观察：' + (config.enabled !== false ? '开启' : '已停用') + ' · 每 ' + seconds + ' 秒读一次前台窗口 · 连续 ' + (config.stablePolls || 2) + ' 次稳定才处理'
      : '引擎离线：定时观察与总结需要 DSH 运行；历史笔记仍可查看下载。'
    $('configLine').innerHTML = ''
    var span = document.createElement('span')
    if (!engine.online) span.className = 'warn'
    span.textContent = line
    $('configLine').appendChild(span)
  }

  function renderForeground(live) {
    var fg = live.foreground
    $('liveAt').textContent = fg && fg.at ? fmtTime(fg.at) : '—'
    var proc = $('fgProc')
    var verdict = $('fgVerdict')
    var title = $('fgTitle')
    var note = $('fgNote')

    if (!fg) {
      proc.textContent = '—'
      verdict.className = 'verdict'
      verdict.textContent = '读不到窗口'
      title.textContent = '无法读取前台窗口（PowerShell 不可用？）'
      note.textContent = ''
      return
    }

    proc.textContent = fg.proc || '未知进程'
    title.textContent = fg.title || '（无标题）'

    if (fg.ok) {
      if (live.alreadySeen) {
        verdict.className = 'verdict seen'
        verdict.textContent = '已总结 · 静默'
        note.textContent = '识别为：' + fg.matched + '（在去重表里，不会重复生成）'
      } else {
        verdict.className = 'verdict ok'
        verdict.textContent = 'B 站课程 · 待处理'
        note.textContent = '识别为：' + fg.matched + '（连续 ' + ($('stableInput').value || 2) + ' 次稳定后自动开始总结）'
      }
    } else {
      verdict.className = 'verdict skip'
      verdict.textContent = '忽略'
      note.textContent = fg.reason || ''
    }
  }

  function renderLog(lines) {
    var key = (lines || []).join('|')
    if (key === state.lastLogKey) return
    state.lastLogKey = key
    var list = $('logList')
    list.innerHTML = ''
    var tail = (lines || []).slice(-40)
    if (!tail.length) {
      var empty = document.createElement('li')
      empty.textContent = '暂无日志。'
      list.appendChild(empty)
      return
    }
    tail.forEach(function (line) {
      var li = document.createElement('li')
      var match = /^\[([^\]]+)\]\s?([\s\S]*)$/.exec(line)
      var time = ''
      var text = line
      if (match) {
        time = fmtShort(new Date(match[1]).getTime())
        text = match[2]
      }
      if (/失败|错误|error/i.test(text)) li.className = 'err'
      var t = document.createElement('span')
      t.className = 't'
      t.textContent = time
      li.appendChild(t)
      li.appendChild(document.createTextNode(text))
      list.appendChild(li)
    })
    list.scrollTop = list.scrollHeight
  }

  function renderVideos(videos) {
    var list = $('videoList')
    list.innerHTML = ''
    var all = videos || []
    var subjects = {}
    all.forEach(function (v) { subjects[v.subject || '未分类'] = true })
    $('summaryCount').textContent = all.length
      ? all.length + ' 个视频 · ' + Object.keys(subjects).length + ' 个学科'
      : '暂无'

    if (!all.length) {
      var p = document.createElement('p')
      p.className = 'empty'
      p.textContent = '还没有总结。打开一个 B 站课程视频，或点「立即扫描」。'
      list.appendChild(p)
      return
    }

    all.forEach(function (video) {
      var item = document.createElement('div')
      item.className = 'video'

      var row = document.createElement('div')
      row.className = 'row1'
      var chip = document.createElement('span')
      chip.className = 'subject'
      chip.textContent = video.subject || '未分类'
      row.appendChild(chip)
      item.appendChild(row)

      var title = document.createElement('p')
      title.className = 'title'
      title.textContent = video.title || ''
      item.appendChild(title)

      var meta = document.createElement('div')
      meta.className = 'meta'
      var parts = [
        fmtTime(video.at),
        '知识点 ' + (video.points || 0),
        '弹幕 ' + (video.danmaku || 0),
        '评论 ' + (video.comments || 0),
      ]
      if (video.bvid) parts.push(video.bvid)
      parts.forEach(function (text) {
        var s = document.createElement('span')
        s.textContent = text
        meta.appendChild(s)
      })
      item.appendChild(meta)

      if (video.docx) {
        var link = document.createElement('a')
        link.className = 'open'
        link.href = fileUrl(video.docx)
        link.textContent = '打开 Word'
        item.appendChild(link)
      }
      list.appendChild(item)
    })
  }

  function renderDocs(docs) {
    var manuals = $('manualList')
    manuals.innerHTML = ''
    var list = (docs && docs.manuals) || []
    if (!list.length) {
      var p = document.createElement('p')
      p.className = 'empty'
      p.textContent = '暂无学科手册。'
      manuals.appendChild(p)
    }
    list.forEach(function (doc) {
      manuals.appendChild(docRow(doc.subject + ' · 学习手册', doc))
    })

    var overviews = $('overviewList')
    overviews.innerHTML = ''
    var items = (docs && docs.overviews) || []
    if (!items.length) {
      var q = document.createElement('p')
      q.className = 'empty'
      q.textContent = '暂无总览文档。'
      overviews.appendChild(q)
    }
    items.forEach(function (doc) {
      overviews.appendChild(docRow(doc.name, doc))
    })
  }

  function docRow(label, doc) {
    var row = document.createElement('div')
    row.className = 'doc'
    var name = document.createElement('span')
    name.textContent = label
    row.appendChild(name)
    var right = document.createElement('span')
    right.className = 'muted'
    right.textContent = fmtSize(doc.bytes)
    row.appendChild(right)
    var link = document.createElement('a')
    link.href = fileUrl(doc.path)
    link.textContent = '下载'
    row.appendChild(link)
    return row
  }

  // ---------- 数据加载 ----------

  function loadOverview() {
    return getJson('/api/overview').then(function (data) {
      if (!data || !data.ok) return
      renderEngine(data.engine)
      renderVideos(data.videos)
      renderDocs(data.docs)
      scheduleLive()
    }).catch(function () { /* 服务暂时不可用 */ })
  }

  function loadLive() {
    return getJson('/api/live').then(function (data) {
      if (!data || !data.ok) return
      renderForeground(data)
      renderLog(data.log)
    }).catch(function () { /* 忽略单次失败 */ })
  }

  function scheduleLive() {
    if (state.liveTimer) clearInterval(state.liveTimer)
    var every = Math.max(2000, state.intervalMs || 8000)
    state.liveTimer = setInterval(loadLive, every)
    loadLive()
  }

  // ---------- 交互 ----------

  function pushConfig(patch) {
    return postJson('/api/engine', patch).then(function (out) {
      if (out.status !== 200 || !out.data || out.data.ok === false) {
        toast(out.data && out.data.reason ? out.data.reason : '修改失败（引擎离线？）', true)
        return
      }
      var config = out.data.config || {}
      if (config.pollIntervalMs) state.intervalMs = config.pollIntervalMs
      $('intervalOut').textContent = Math.round(state.intervalMs / 1000) + ' 秒'
      scheduleLive()
      toast('已更新：每 ' + Math.round(state.intervalMs / 1000) + ' 秒观察一次 · 稳定 ' + (config.stablePolls || 2) + ' 次')
      loadOverview()
    })
  }

  function runScan(title) {
    if (state.busy) return
    if (!state.engineOnline) {
      toast('总结引擎离线（DSH 未运行），无法生成', true)
      return
    }
    state.busy = true
    var button = $('scanBtn')
    var manualButton = $('manualBtn')
    button.disabled = true
    manualButton.disabled = true
    button.textContent = '处理中…'
    var payload = title ? { title: title } : {}
    postJson('/api/scan', payload).then(function (out) {
      var data = out.data || {}
      if (out.status === 200 && data.ok) {
        var first = String(data.message || '已完成').split('\n')[0]
        toast(first)
        if (title) $('manualTitle').value = ''
      } else {
        toast(data.message || data.reason || '扫描失败', true)
      }
      loadOverview()
      loadLive()
    }).catch(function () {
      toast('请求失败', true)
    }).then(function () {
      state.busy = false
      button.disabled = false
      manualButton.disabled = false
      button.textContent = '立即扫描'
    })
  }

  function bind() {
    $('intervalRange').addEventListener('input', function () {
      $('intervalOut').textContent = this.value + ' 秒'
    })
    $('intervalRange').addEventListener('change', function () {
      pushConfig({ pollIntervalMs: Number(this.value) * 1000 })
    })

    Array.prototype.forEach.call(document.querySelectorAll('.chip'), function (chip) {
      chip.addEventListener('click', function () {
        var seconds = Number(chip.getAttribute('data-seconds'))
        $('intervalRange').value = String(seconds)
        $('intervalOut').textContent = seconds + ' 秒'
        pushConfig({ pollIntervalMs: seconds * 1000 })
      })
    })

    $('stableInput').addEventListener('change', function () {
      var value = Math.min(10, Math.max(1, Math.round(Number(this.value) || 2)))
      this.value = String(value)
      pushConfig({ stablePolls: value })
    })

    $('enabledToggle').addEventListener('change', function () {
      var enabled = this.checked
      pushConfig({ enabled: enabled })
      toast(enabled ? '定时观察已开启' : '定时观察已停用')
    })

    $('manualBtn').addEventListener('click', function () { runScan($('manualTitle').value.trim()) })
    $('manualTitle').addEventListener('keydown', function (event) {
      if (event.key === 'Enter') runScan(this.value.trim())
    })

    $('scanBtn').addEventListener('click', function () { runScan('') })
  }

  bind()
  loadOverview()
  setInterval(function () { loadOverview() }, 15000)
})()
