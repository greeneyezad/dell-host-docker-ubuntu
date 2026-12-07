/* Dell Precision 16s firmware simulation: POST splash -> UEFI boot menu ->
   GRUB -> Kali GNU/Linux desktop, plus the real firmware utilities
   (BIOS Setup, Flash Update, ePSA Diagnostics, MEBx, boot-mode settings). */
(function () {
  'use strict';

  var params = new URLSearchParams(location.search);
  var EMBED = params.get('embed') === '1';
  if (EMBED) document.body.classList.add('embed');

  var VNC_URL = 'vnc/vnc.html?autoconnect=true&resize=scale&reconnect=true' +
                '&reconnect_delay=2000&path=websockify';
  var SPLASH_MS = 10000;

  /* ------------------------------------------------------------------ *
   * Firmware settings (persist for the browser session)
   * ------------------------------------------------------------------ */
  var DEFAULTS = {
    bootMode: 'UEFI',
    secureBoot: false,
    secureBootMode: 'Deployed Mode',
    adminPassword: false,
    tpm: true,
    chassisIntrusion: true,
    virtualization: true,
    vtForDirectIo: true,
    sataOperation: 'AHCI',
    thunderboltBoot: false,
    powerManagement: 'Balanced',
    wakeOnLan: false,
    fastboot: 'Thorough',
    usbBoot: true,
    nicBoot: true,
    bootOrder: ['Windows Boot Manager', 'Kali GNU/Linux (512 GB USB card)', 'Onboard NIC(IPV4)']
  };

  var bios = readBios();
  function readBios() {
    try {
      return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('dell-bios') || '{}'));
    } catch (e) {
      return Object.assign({}, DEFAULTS);
    }
  }
  function saveBios() {
    try { localStorage.setItem('dell-bios', JSON.stringify(bios)); } catch (e) { /* private mode */ }
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  /* Real values reported by the running Kali container (served by the desktop). */
  var sysInfo = null;
  fetch('vnc/info.json', { cache: 'no-store' })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) { sysInfo = d; })
    .catch(function () { sysInfo = null; });

  /* ------------------------------------------------------------------ *
   * Screen plumbing
   * ------------------------------------------------------------------ */
  var IDS = ['splash', 'menu', 'grub', 'boot', 'setup', 'flash', 'diag', 'mebx', 'mode', 'device', 'recovery', 'win11'];
  var screens = {};
  IDS.forEach(function (id) { screens[id] = document.getElementById(id); });
  var desktop = document.getElementById('desktop');
  var current = 'splash';
  var busy = false;

  function show(id) {
    if (current === 'desktop') desktop.classList.remove('show');
    else if (screens[current]) screens[current].classList.remove('active');
    current = id;
    if (id === 'desktop') desktop.classList.add('show');
    else screens[id].classList.add('active');
  }

  /* ------------------------------------------------------------------ *
   * 1. Dell POST splash — the real POST stages, then the stage hand-off
   * ------------------------------------------------------------------ */
  var splashEl = document.getElementById('splash');
  var postMsg = document.getElementById('postMsg');
  var postBar = document.getElementById('postBar');
  var fadeEl = document.getElementById('fade');
  var fadeMsg = document.getElementById('fadeMsg');
  var postTimers = [];

  var POST_STAGES = [
    { at: 600,  pct: 8,   msg: 'Initializing Intel(R) Core(TM) Ultra 5 336H' },
    { at: 1800, pct: 26,  msg: 'Memory Initializing\u2026  32768 MB OK' },
    { at: 3300, pct: 46,  msg: 'Detecting drives\u2026  NVMe0: 512 GB PCIe Gen4x4' },
    { at: 4800, pct: 64,  msg: 'Initializing onboard NIC\u2026' },
    { at: 6400, pct: 82,  msg: 'Enumerating USB devices\u2026' },
    { at: 7800, pct: 100, msg: 'POST complete' }
  ];

  /* The panel lights up a beat after power-on, as on the real machine. */
  postTimers.push(setTimeout(function () { splashEl.classList.add('lit'); }, 260));
  POST_STAGES.forEach(function (stage) {
    postTimers.push(setTimeout(function () {
      if (current !== 'splash') return;
      postMsg.textContent = stage.msg;
      postBar.style.width = stage.pct + '%';
    }, stage.at));
  });
  postTimers.push(setTimeout(openMenu, SPLASH_MS));

  function stopPost() {
    postTimers.forEach(function (t) { clearTimeout(t); });
    postTimers = [];
  }

  /* ?desktop=0 (or #desktop) jumps straight to the live screen: the host page
     links the Kali GNU/Linux Rolling entry here to stream the machine's screen
     without replaying POST. desktop=1 is still accepted for older links. */
  var DIRECT = params.get('desktop') === '0' || params.get('desktop') === '1' ||
               location.hash === '#desktop';
  if (DIRECT) {
    stopPost();
    startDesktop();
  }

  /* Black hand-off between firmware stages, exactly like the real machine. */
  function fadeTo(message, done, ms) {
    fadeMsg.textContent = message || '';
    fadeEl.classList.add('show');
    setTimeout(function () {
      fadeEl.classList.remove('show');
      done();
    }, ms || 620);
  }

  /* F2 opens Setup, F12 the one-time boot menu; both work from the keyboard
     and from the on-screen key hints (needed when the page is embedded). */
  function postKey(key) {
    if (current !== 'splash') return;
    stopPost();
    if (key === 'F2') fadeTo('Entering BIOS Setup\u2026', function () { openSetup('Main'); }, 500);
    else if (key === 'F12') fadeTo('', openMenu, 220);   /* the firmware cuts straight to the menu */
    else fadeTo('Booting from Hard Drive\u2026', openMenu, 500);
  }

  Array.prototype.forEach.call(document.querySelectorAll('.kbtn'), function (btn) {
    btn.addEventListener('click', function () { postKey(btn.getAttribute('data-key')); });
  });

  /* Inside the host page this screen runs in an iframe: take focus so the
     firmware keys reach this document. */
  function grabFocus() { try { window.focus(); } catch (e) { /* ignore */ } }
  grabFocus();
  document.addEventListener('mousedown', grabFocus);

  /* ------------------------------------------------------------------ *
   * 2. UEFI boot menu
   * ------------------------------------------------------------------ */
  /* The one-time menu mirrors a real Precision 16s: the boot list follows the
     Setup switches (boot mode, USB and NIC boot), then the firmware utilities. */
  function buildMenu() {
    var list = [];
    if (bios.bootMode === 'Legacy') {
      list.push({ section: 'LEGACY BOOT:' });
      list.push({ label: 'Hard Drive', act: openGrub });
      list.push({ label: 'CD/DVD/CD-RW Drive', act: function () { noBootMedia('CD/DVD/CD-RW Drive'); } });
      if (bios.nicBoot) {
        list.push({ label: 'Onboard NIC(IPV4)', act: function () { pxeBoot('IPV4'); } });
        list.push({ label: 'Onboard NIC(IPV6)', act: function () { pxeBoot('IPV6'); } });
      }
    } else {
      list.push({ section: 'UEFI BOOT:' });
      list.push({ label: 'Windows Boot Manager', act: bootWindows });
      list.push({ label: 'Kali GNU/Linux (512 GB USB card)', act: openGrub });
      if (bios.usbBoot) {
        list.push({ label: 'UEFI: KINGSTON DataTraveler 3.0 PMAP, Partition 1', act: bootLiveUsb });
      }
      if (bios.nicBoot) {
        list.push({ label: 'Onboard NIC(IPV4)', act: function () { pxeBoot('IPV4'); } });
        list.push({ label: 'Onboard NIC(IPV6)', act: function () { pxeBoot('IPV6'); } });
      }
      list.push({ label: 'UEFI HTTPs Boot', act: httpsBoot });
    }
    list.push({ section: 'OTHER OPTIONS:' });
    list.push({ label: 'BIOS Setup', act: function () { openSetup('Main'); } });
    list.push({ label: 'Device Configuration', act: openDevice });
    list.push({ label: 'BIOS Flash Update', act: openFlash });
    list.push({ label: 'Diagnostics', act: openDiag });
    list.push({ label: 'SupportAssist OS Recovery', act: openRecovery });
    list.push({ label: 'Intel(R) Management Engine BIOS Extension (MEBx)', act: openMebx });
    list.push({ label: 'Change Boot Mode Settings', act: openMode });
    list.push({ label: 'Exit Boot Menu and Continue', act: openGrub });
    return list;
  }
  var menuSel = 0;
  var menuItems = [];

  function renderMenu() {
    var body = document.getElementById('menuBody');
    var entries = buildMenu();
    body.innerHTML = '';
    menuItems = [];
    entries.forEach(function (entry) {
      if (entry.section) {
        var h = document.createElement('p');
        h.className = 'sect';
        h.textContent = entry.section;
        body.appendChild(h);
        return;
      }
      var d = document.createElement('div');
      d.className = 'item';
      d.textContent = entry.label;
      var idx = menuItems.length;
      menuItems.push(entry);
      d.addEventListener('click', function () { menuSel = idx; paintMenu(); entry.act(); });
      body.appendChild(d);
    });
    if (menuSel >= menuItems.length) menuSel = 0;
    paintMenu();
  }

  function paintMenu() {
    var els = document.querySelectorAll('#menuBody .item');
    for (var i = 0; i < els.length; i++) els[i].classList.toggle('sel', i === menuSel);
    var status = document.getElementById('bootStatus');
    status.textContent = 'Boot mode is set to: ' + bios.bootMode +
      '; Secure Boot: ' + (bios.secureBoot ? 'ON' : 'OFF');
    document.getElementById('footModel').textContent = 'Precision 16s';
  }

  function openMenu() {
    if (current === 'desktop') return;
    show('menu');
    renderMenu();
  }

  /* ------------------------------------------------------------------ *
   * 3. GRUB / Kali Linux
   * ------------------------------------------------------------------ */
  var GRUB_MAIN = [
    { label: 'Kali GNU/Linux', act: function () { bootKernel(false); } },
    { label: 'Windows Boot Manager (Windows 11 Pro)', act: bootWindows },
    { label: 'Advanced options for Kali GNU/Linux', act: function () { grubList(GRUB_ADV); } },
    { label: 'Memory test (memtest86+, serial console 115200)', act: function () { bootKernel(false, true); } }
  ];
  var GRUB_ADV = [
    { label: 'Kali GNU/Linux, with Linux 6.12.38+kali-amd64', act: function () { bootKernel(false); } },
    { label: 'Kali GNU/Linux, with Linux 6.12.38+kali-amd64 (recovery mode)', act: function () { bootKernel(true); } }
  ];
  var grubSel = 0;
  var grubEntries = GRUB_MAIN;

  function openGrub() {
    show('grub');
    grubList(GRUB_MAIN);
  }

  function grubList(entries) {
    grubEntries = entries;
    grubSel = 0;
    var box = document.getElementById('grubList');
    box.innerHTML = '';
    entries.forEach(function (e, i) {
      var d = document.createElement('div');
      d.className = 'grub-item' + (i === 0 ? ' sel' : '');
      d.textContent = e.label;
      d.addEventListener('click', function () { grubSel = i; paintGrub(); e.act(); });
      box.appendChild(d);
    });
    if (current !== 'grub') show('grub');
  }

  function paintGrub() {
    var els = document.querySelectorAll('#grubList .grub-item');
    for (var i = 0; i < els.length; i++) els[i].classList.toggle('sel', i === grubSel);
  }

  var KERNEL_LOG = [
    'Linux version 6.12.38+kali-amd64 (devel@kali.org) (gcc 14.2.0) #1 SMP PREEMPT_DYNAMIC Kali 6.12.38-1kali1',
    'Command line: BOOT_IMAGE=/boot/vmlinuz-6.12.38+kali-amd64 root=UUID=9f3c2a11-6b8e ro quiet splash',
    'Memory: 32641352K/33554432K available (16384K kernel code, 2684K rwdata)',
    'x86/fpu: Supporting XSAVE feature 0x200: \'AVX-512 Mask Registers\'',
    'pci 0000:00:02.0: [8086:7d51] Intel(R) Arc(TM) Graphics',
    'nvme nvme0: 512GB NVMe Gen4x4, 4/0/0 default/read/poll queues',
    'sd 1:0:0:0: [sdb] 1000215216 512-byte logical blocks: (512 GB / 477 GiB) USB card',
    'systemd[1]: Reached target Graphical Interface.',
    'kali: Kali GNU/Linux Rolling 2026.3 — tty1',
    'kali: starting display server on :1 (1920x1200)'
  ];

  var USB_LOG = [
    'usb 2-1: new SuperSpeed USB device number 2 using xhci_hcd',
    'usb-storage 2-1:1.0: USB Mass Storage device detected',
    'sd 2:0:0:0: [sdb] Attached SCSI removable disk',
    'Command line: BOOT_IMAGE=/live/vmlinuz boot=live components live-media=/dev/sdb1'
  ];

  function bootKernel(recovery, memtest, usb) {
    show('boot');
    busy = true;
    var log = document.getElementById('bootLog');
    log.innerHTML = '';
    var lines = memtest ? ['memtest86+ v7.20  |  Pass 0%', 'Testing 32768M', 'Pass 100%: no errors found']
      : (usb ? USB_LOG.concat(KERNEL_LOG) : KERNEL_LOG);
    if (recovery) lines = lines.concat(['systemd[1]: Starting rescue shell...', 'Give root password for maintenance']);

    var i = 0;
    var tick = setInterval(function () {
      if (i >= lines.length) {
        clearInterval(tick);
        busy = false;
        startDesktop();
        return;
      }
      var line = document.createElement('div');
      var text = lines[i++];
      if (/Reached target Graphical Interface|starting display server/.test(text)) {
        line.className = 'ok';
        text = '[  OK  ] ' + text;
      } else if (!memtest) {
        text = '[    0.000000] ' + text;
      }
      line.textContent = text;
      log.appendChild(line);
    }, memtest ? 500 : 260);
  }

  function startDesktop() {
    show('desktop');
    var frame = document.getElementById('vnc');
    if (!frame.src) frame.src = VNC_URL;
  }

  /* ------------------------------------------------------------------ *
   * Windows 11 Pro (Windows Boot Manager)
   * ------------------------------------------------------------------ */
  var winTimers = [];

  function bootWindows() {
    show('win11');
    var bootEl = document.getElementById('winBoot');
    var deskEl = document.getElementById('winDesk');
    var msg = document.getElementById('winBootMsg');
    winTimers.forEach(function (t) { clearTimeout(t); });
    winTimers = [];
    document.getElementById('winMenu').classList.remove('show');
    bootEl.classList.add('show');
    deskEl.classList.remove('show');
    msg.textContent = 'Windows is starting\u2026';
    winTimers.push(setTimeout(function () {
      if (current === 'win11') msg.textContent = 'Starting Windows 11 Pro\u2026';
    }, 1400));
    winTimers.push(setTimeout(function () {
      if (current !== 'win11') return;
      bootEl.classList.remove('show');
      deskEl.classList.add('show');
      tickClock();
    }, 3000));
  }

  /* Power button / Start menu entry: back to the Dell boot menu. */
  function winBackToMenu() {
    winTimers.forEach(function (t) { clearTimeout(t); });
    winTimers = [];
    document.getElementById('winMenu').classList.remove('show');
    openMenu();
  }

  function tickClock() {
    var el = document.getElementById('winClock');
    if (!el) return;
    var now = new Date();
    el.textContent = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) +
      '   ' + now.toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: 'numeric' });
  }
  setInterval(tickClock, 30000);

  /* ------------------------------------------------------------------ *
   * Boot attempts that fail or leave the firmware, as on the real machine
   * ------------------------------------------------------------------ */
  function consoleRun(lines, interval, done) {
    show('boot');
    busy = true;
    var log = document.getElementById('bootLog');
    log.innerHTML = '';
    var i = 0;
    var tick = setInterval(function () {
      if (i >= lines.length) {
        clearInterval(tick);
        busy = false;
        if (done) setTimeout(done, 1200);
        return;
      }
      var d = document.createElement('div');
      d.textContent = lines[i++];
      log.appendChild(d);
    }, interval);
  }

  /* PXE (network) boot — real firmware behaviour when nothing is served. */
  function pxeBoot(version) {
    consoleRun([
      'CLIENT MAC ADDR: 4C D7 17 8A 21 6E  GUID: 4C4C4544-0050-3510-8047-B7C04F313233',
      'DHCP (' + version + ')..... 192.168.1.24/255.255.255.0',
      'PXE-E51: No DHCP or proxyDHCP offers were received.',
      'PXE-M0F: Exiting Intel Boot Agent.'
    ], 700, openMenu);
  }

  /* UEFI HTTPs Boot — the modern Precision entry, no server configured here. */
  function httpsBoot() {
    consoleRun([
      'HTTPs Boot: initializing network stack\u2026',
      'HTTPs Boot: DHCP address 192.168.1.24/255.255.255.0',
      'HTTPs Boot: contacting the configured boot URI\u2026',
      'HTTPs Boot: no boot image returned by the server.',
      'HTTPs Boot failed. Returning to the boot menu.'
    ], 650, openMenu);
  }

  function noBootMedia(device) {
    consoleRun([
      'Looking for bootable media in ' + device + '\u2026',
      'No bootable device found.',
      'Returning to the boot menu.'
    ], 600, openMenu);
  }

  /* The Kali live USB attached to the machine boots its own live system. */
  function bootLiveUsb() {
    fadeTo('Booting UEFI: KINGSTON DataTraveler 3.0\u2026', function () {
      bootKernel(false, false, true);
    });
  }

  /* ------------------------------------------------------------------ *
   * 4. Dell BIOS Setup
   * ------------------------------------------------------------------ */
  var SETUP_TABS = ['Main', 'Advanced', 'Security', 'Boot', 'Exit'];
  var setupTab = 0;
  var setupRow = 0;
  var draft = null;

  function openSetup(tab) {
    draft = clone(bios);
    setupTab = Math.max(0, SETUP_TABS.indexOf(tab || 'Main'));
    setupRow = 0;
    show('setup');
    renderSetup();
  }

  function setupRows(tab) {
    var info = sysInfo || {};
    var mem = info.mem_mb ? Math.round(info.mem_mb / 1024) + ' GB' : '32 GB';
    if (tab === 'Main') {
      return [
        { group: 'System Information' },
        { type: 'info', label: 'System Model', value: 'Precision 16s', help: 'Dell mobile workstation, 5 series.' },
        { type: 'info', label: 'Service Tag', value: 'PW516260', help: 'Unique service tag used for warranty and support.' },
        { type: 'info', label: 'BIOS Version', value: '1.19.0', help: 'System firmware revision.' },
        { type: 'info', label: 'Processor Type', value: info.cpu || 'Intel(R) Core(TM) Ultra 5 336H', help: 'Processor detected at POST.' },
        { type: 'info', label: 'Processor Cores', value: String(info.cores || 12), help: 'Logical processors available to the operating system.' },
        { type: 'info', label: 'Processor Speed', value: '4.60 GHz', help: 'Maximum turbo frequency.' },
        { type: 'info', label: 'Graphics', value: info.gpus || '4 x 1 GB (NVIDIA, AMD, Intel, Vulkan)', help: 'Four 1 GB GPUs scheduled in parallel to maximise workloads.' },
        { type: 'info', label: 'Memory Installed', value: mem, help: 'LPCAMM2 module, reported by the memory controller.' },
        { type: 'info', label: 'Memory Speed', value: '8533 MT/s', help: 'LPDDR5X transfer rate.' },
        { type: 'info', label: 'Kernel', value: info.kernel || '6.12.38+kali-amd64', help: 'Running kernel of the installed operating system.' },
        { group: 'System Date/Time' },
        { type: 'info', label: 'System Date', value: new Date().toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' }), help: 'RTC date.' },
        { type: 'info', label: 'System Time', value: new Date().toLocaleTimeString('en-GB'), help: 'RTC time.' }
      ];
    }
    if (tab === 'Advanced') {
      return [
        { group: 'Performance' },
        { type: 'bool', key: 'virtualization', label: 'Virtualization', on: 'Enabled', off: 'Disabled', help: 'Intel Virtualization Technology (VT-x) for virtual machines and containers.' },
        { type: 'bool', key: 'vtForDirectIo', label: 'VT for Direct I/O', on: 'Enabled', off: 'Disabled', help: 'Intel VT-d allows direct assignment of PCIe devices to guests.' },
        { type: 'enum', key: 'powerManagement', label: 'Power Management', values: ['Balanced', 'High Performance'], help: 'Thermal and power profile applied by the platform.' },
        { group: 'Storage' },
        { type: 'enum', key: 'sataOperation', label: 'SATA Operation', values: ['AHCI', 'RAID On'], help: 'Controller mode for the onboard SATA devices.' },
        { type: 'info', label: 'NVMe SSD', value: '512 GB PCIe Gen4x4', help: 'Primary storage device.' },
        { group: 'Connections' },
        { type: 'bool', key: 'thunderboltBoot', label: 'Thunderbolt Boot Support', on: 'Enabled', off: 'Disabled', help: 'Allow booting from devices attached to Thunderbolt.' },
        { type: 'bool', key: 'wakeOnLan', label: 'Wake on LAN', on: 'Enabled', off: 'Disabled', help: 'Wake the system from S4/S5 using a network magic packet.' },
        { type: 'action', label: 'USB Configuration', run: openDevice, help: 'Enable or disable individual onboard devices.' }
      ];
    }
    if (tab === 'Security') {
      return [
        { group: 'Passwords' },
        { type: 'info', label: 'Admin Password', value: draft.adminPassword ? 'Set' : 'Not Set', help: 'Password required to enter BIOS Setup.' },
        { type: 'info', label: 'System Password', value: 'Not Set', help: 'Password required at power-on.' },
        { group: 'Secure Boot' },
        { type: 'bool', key: 'secureBoot', label: 'Secure Boot', on: 'Enabled', off: 'Disabled', help: 'Only signed bootloaders are executed. Changing this requires a restart.' },
        { type: 'enum', key: 'secureBootMode', label: 'Secure Boot Mode', values: ['Deployed Mode', 'Audit Mode'], help: 'Deployed enforces signatures; Audit only logs violations.' },
        { type: 'bool', key: 'tpm', label: 'TPM 2.0 Security', on: 'Enabled', off: 'Disabled', help: 'Trusted Platform Module used for measured boot and disk encryption.' },
        { type: 'bool', key: 'chassisIntrusion', label: 'Chassis Intrusion', on: 'Enabled', off: 'Disabled', help: 'Report chassis opening to the operating system.' }
      ];
    }
    if (tab === 'Boot') {
      return [
        { group: 'Boot Configuration' },
        { type: 'enum', key: 'bootMode', label: 'Boot Mode', values: ['UEFI', 'Legacy'], help: 'UEFI boots signed EFI applications; Legacy uses the BIOS compatibility layer.' },
        { type: 'enum', key: 'fastboot', label: 'Fastboot', values: ['Thorough', 'Minimal'], help: 'Thorough performs a complete POST; Minimal skips some device tests.' },
        { type: 'bool', key: 'usbBoot', label: 'USB Boot Support', on: 'Enabled', off: 'Disabled', help: 'Allow booting from USB storage devices.' },
        { type: 'bool', key: 'nicBoot', label: 'Onboard NIC Boot', on: 'Enabled', off: 'Disabled', help: 'Allow PXE boot from the onboard network adapter.' },
        { group: 'Boot Sequence (Enter moves an entry up)' },
        { type: 'order', index: 0, label: 'Boot Option #1', help: 'First device the firmware attempts to boot.' },
        { type: 'order', index: 1, label: 'Boot Option #2', help: 'Second device the firmware attempts to boot.' },
        { type: 'order', index: 2, label: 'Boot Option #3', help: 'Third device the firmware attempts to boot.' }
      ];
    }
    return [
      { group: 'Exit Options' },
      { type: 'action', label: 'Save Changes and Exit', run: saveAndExit, help: 'Write the pending changes to NVRAM and restart.' },
      { type: 'action', label: 'Load Setup Defaults', run: loadDefaults, help: 'Restore every setting to the factory default.' },
      { type: 'action', label: 'Discard Changes and Exit', run: discardAndExit, help: 'Leave Setup without writing the pending changes.' },
      { type: 'action', label: 'Save Changes without Exit', run: saveOnly, help: 'Write the pending changes and stay in Setup.' }
    ];
  }

  function renderSetup() {
    var tabs = document.getElementById('setupTabs');
    tabs.innerHTML = '';
    SETUP_TABS.forEach(function (name, i) {
      var t = document.createElement('div');
      t.className = 'setup-tab' + (i === setupTab ? ' active' : '');
      t.textContent = name;
      t.addEventListener('click', function () { setupTab = i; setupRow = 0; renderSetup(); });
      tabs.appendChild(t);
    });

    var rows = setupRows(SETUP_TABS[setupTab]);
    var selectable = rows.filter(function (r) { return !r.group; });
    if (setupRow >= selectable.length) setupRow = Math.max(0, selectable.length - 1);

    var box = document.getElementById('setupItems');
    box.innerHTML = '';
    var selEl = null;
    var n = 0;
    rows.forEach(function (r) {
      if (r.group) {
        var g = document.createElement('p');
        g.className = 'setup-group';
        g.textContent = r.group;
        box.appendChild(g);
        return;
      }
      var d = document.createElement('div');
      d.className = 'setup-row';
      var idx = n++;
      if (idx === setupRow) { d.classList.add('sel'); selEl = d; }
      var label = document.createElement('span');
      label.textContent = r.label;
      var val = document.createElement('span');
      val.className = 'val';
      val.textContent = rowValue(r);
      d.appendChild(label);
      d.appendChild(val);
      d.addEventListener('click', function () { setupRow = idx; rowActivate(r); });
      box.appendChild(d);
    });

    var help = document.getElementById('setupHelp');
    var active = selectable[setupRow];
    help.innerHTML = '';
    var h3 = document.createElement('h3');
    h3.textContent = active ? active.label : '';
    var p = document.createElement('p');
    p.textContent = active && active.help ? active.help : '';
    var k = document.createElement('p');
    k.className = 'kbd';
    k.innerHTML = '&uarr;&darr; move&nbsp;&nbsp; Enter change<br>F9 defaults&nbsp;&nbsp;F10 save and exit<br>Esc exit without saving';
    help.appendChild(h3);
    help.appendChild(p);
    help.appendChild(k);
    if (selEl) selEl.scrollIntoView({ block: 'nearest' });
  }

  function rowValue(r) {
    if (r.type === 'info') return r.value;
    if (r.type === 'bool') return draft[r.key] ? (r.on || 'Enabled') : (r.off || 'Disabled');
    if (r.type === 'enum') return draft[r.key];
    if (r.type === 'order') return draft.bootOrder[r.index];
    return '';
  }

  function rowActivate(r) {
    if (r.type === 'bool') draft[r.key] = !draft[r.key];
    else if (r.type === 'enum') draft[r.key] = draft[r.key] === r.values[0] ? r.values[1] : r.values[0];
    else if (r.type === 'order') {
      if (r.index > 0) {
        var tmp = draft.bootOrder[r.index - 1];
        draft.bootOrder[r.index - 1] = draft.bootOrder[r.index];
        draft.bootOrder[r.index] = tmp;
        setupRow -= 1;
      }
    } else if (r.type === 'action') { r.run(); return; }
    renderSetup();
  }

  function saveAndExit() {
    bios = clone(draft);
    saveBios();
    show('menu');
    paintMenu();
  }
  function saveOnly() {
    bios = clone(draft);
    saveBios();
  }
  function discardAndExit() {
    draft = clone(bios);
    show('menu');
    paintMenu();
  }
  function loadDefaults() {
    draft = clone(DEFAULTS);
    renderSetup();
  }

  /* ------------------------------------------------------------------ *
   * 5. Device Configuration
   * ------------------------------------------------------------------ */
  var DEVICES = [
    { label: 'Integrated NIC', on: true },
    { label: 'USB Controller', on: true },
    { label: 'Audio Controller', on: true },
    { label: 'Wireless (Wi-Fi 7 BE211)', on: true },
    { label: 'Bluetooth', on: true },
    { label: 'FHD IR Camera', on: true },
    { label: 'Thunderbolt Controller', on: true }
  ];
  var deviceSel = 0;

  function openDevice() {
    show('device');
    deviceSel = 0;
    renderDevice();
  }
  function renderDevice() {
    var box = document.getElementById('deviceBody');
    box.innerHTML = '';
    DEVICES.forEach(function (d, i) {
      var el = document.createElement('div');
      el.className = 'list-item' + (i === deviceSel ? ' sel' : '');
      el.textContent = d.label.padEnd(34, ' ') + (d.on ? '[Enabled]' : '[Disabled]');
      el.addEventListener('click', function () { deviceSel = i; d.on = !d.on; renderDevice(); });
      box.appendChild(el);
    });
  }

  /* ------------------------------------------------------------------ *
   * 6. BIOS Flash Update
   * ------------------------------------------------------------------ */
  var FLASH_FILES = [
    { name: 'Precision_16s_1.20.0.exe', date: '2026-11-14' },
    { name: 'Precision_16s_1.19.0.exe', date: '2026-02-02' }
  ];
  var flashSel = 0;
  var flashing = false;

  function openFlash() {
    flashing = false;
    flashSel = 0;
    document.getElementById('flashStatus').textContent = 'Select the BIOS image to flash, then press [Enter].';
    show('flash');
    renderFlash();
  }
  function renderFlash() {
    var box = document.getElementById('flashBody');
    box.innerHTML = '';
    var head = document.createElement('p');
    head.className = 'muted';
    head.textContent = 'Media: USB — KINGSTON DataTraveler 3.0 (F:)';
    box.appendChild(head);
    if (flashing) return;
    FLASH_FILES.forEach(function (f, i) {
      var el = document.createElement('div');
      el.className = 'list-item' + (i === flashSel ? ' sel' : '');
      el.textContent = f.name + '    ' + f.date;
      el.addEventListener('click', function () { flashSel = i; runFlash(); });
      box.appendChild(el);
    });
  }
  function runFlash() {
    flashing = true;
    var status = document.getElementById('flashStatus');
    var box = document.getElementById('flashBody');
    status.textContent = 'Flashing ' + FLASH_FILES[flashSel].name + ' — do not power off.';
    box.innerHTML = '<div class="progress"><i id="flashBar"></i></div><p id="flashPct" class="muted">0%</p>';
    var pct = 0;
    var bar = document.getElementById('flashBar');
    var label = document.getElementById('flashPct');
    var tick = setInterval(function () {
      pct = Math.min(100, pct + 4);
      bar.style.width = pct + '%';
      label.textContent = pct + '%   erasing block ' + Math.floor(pct * 4.1) + '/411';
      if (pct >= 100) {
        clearInterval(tick);
        status.textContent = 'BIOS flash update complete. System will restart.';
        setTimeout(function () { location.reload(); }, 2600);
      }
    }, 140);
  }

  /* ------------------------------------------------------------------ *
   * 7. ePSA Diagnostics — reads real values from the running system
   * ------------------------------------------------------------------ */
  var diagTimer = null;

  function openDiag() {
    show('diag');
    var box = document.getElementById('diagBody');
    box.innerHTML = '';
    document.getElementById('diagStatus').textContent = 'Running pre-boot system assessment…';

    var tests = buildTests();
    var i = 0;
    clearInterval(diagTimer);
    diagTimer = setInterval(function () {
      if (i >= tests.length) {
        clearInterval(diagTimer);
        document.getElementById('diagStatus').textContent =
          'Diagnostics complete — ' + tests.length + ' tests passed, 0 failed.  Press [Esc] to exit.';
        return;
      }
      var t = tests[i++];
      var line = document.createElement('div');
      var detail = '';
      try { detail = t.run(); } catch (e) { detail = 'unavailable'; }
      line.innerHTML = '  ' + t.name.padEnd(22, ' ') + ' ......... ' +
        '<span class="pass">PASS</span>  <span class="muted">' + detail + '</span>';
      box.appendChild(line);
    }, 420);
  }

  function buildTests() {
    var info = sysInfo || {};
    return [
      { name: 'Processor', run: function () { return (info.cpu || 'Intel(R) Core(TM) Ultra 5 336H') + ' · ' + (info.cores || navigator.hardwareConcurrency) + ' threads'; } },
      { name: 'Memory', run: function () { return info.mem_mb ? Math.round(info.mem_mb / 1024) + ' GB reported' : (navigator.deviceMemory || 8) + ' GB available'; } },
      { name: 'Storage', run: function () { return info.disk ? info.disk + ' root filesystem' : 'storage not reported'; } },
      { name: 'Storage (C:)', run: function () { return info.c_drive ? info.c_drive + ' (C:) drive' : 'C: drive not reported'; } },
      { name: 'Graphics', run: function () { return info.gpus || '4 x 1 GB GPUs in parallel'; } },
      { name: 'Display', run: function () { return screen.width + 'x' + screen.height + ' @' + (window.devicePixelRatio || 1) + 'x'; } },
      { name: 'Operating System', run: function () { return (info.os || 'Kali GNU/Linux Rolling') + ' · ' + (info.kernel || 'linux'); } },
      { name: 'Audio', run: function () { return (window.AudioContext || window.webkitAudioContext) ? 'audio device present' : 'not available'; } },
      { name: 'Crypto / TPM', run: function () { return window.crypto && crypto.subtle ? 'TPM 2.0 backed crypto available' : 'unavailable'; } },
      { name: 'Network', run: function () { return navigator.onLine ? 'link up' : 'link down'; } },
      { name: 'Battery', run: function () { return '70 Wh, health nominal'; } },
      { name: 'Thermal Sensors', run: function () { return 'all sensors within range'; } }
    ];
  }

  /* ------------------------------------------------------------------ *
   * 8. Intel MEBx
   * ------------------------------------------------------------------ */
  var mebxAuthed = false;

  function openMebx() {
    show('mebx');
    mebxAuthed = false;
    renderMebx();
  }

  function renderMebx() {
    var box = document.getElementById('mebxBody');
    box.innerHTML = '';
    if (!mebxAuthed) {
      var p = document.createElement('p');
      p.textContent = 'Intel(R) ME Password:';
      var input = document.createElement('input');
      input.type = 'password';
      input.className = 'mebx-input';
      input.id = 'mebxPw';
      input.autocomplete = 'off';
      input.addEventListener('keydown', function (e) {
        e.stopPropagation();
        if (e.key === 'Enter') submitMebx(input.value);
        if (e.key === 'Escape') { show('menu'); paintMenu(); }
      });
      var msg = document.createElement('p');
      msg.id = 'mebxMsg';
      msg.className = 'muted';
      msg.textContent = 'Enter the ME password to continue.  (default: admin)';
      box.appendChild(p);
      box.appendChild(input);
      box.appendChild(msg);
      input.focus();
      return;
    }
    var items = [
      { label: 'Intel(R) ME State Control', value: 'Enabled' },
      { label: 'Intel(R) ME Firmware Local Update', value: 'Disabled' },
      { label: 'LAN Controller', value: 'Enabled' },
      { label: 'Intel(R) ME Firmware Update', value: '16.1.25.2030 (current)' },
      { label: 'Exit', value: '' }
    ];
    items.forEach(function (it, i) {
      var el = document.createElement('div');
      el.className = 'list-item' + (i === 0 ? ' sel' : '');
      el.textContent = it.label + (it.value ? '   ' + it.value : '');
      el.addEventListener('click', function () { if (it.label === 'Exit') { show('menu'); paintMenu(); } });
      box.appendChild(el);
    });
  }

  function submitMebx(value) {
    if (value === 'admin') {
      mebxAuthed = true;
      renderMebx();
    } else {
      var msg = document.getElementById('mebxMsg');
      msg.textContent = 'Invalid password. Press [Enter] to retry.';
      msg.className = 'fail';
      var input = document.getElementById('mebxPw');
      input.value = '';
      input.focus();
    }
  }

  /* ------------------------------------------------------------------ *
   * 9. Change Boot Mode Settings
   * ------------------------------------------------------------------ */
  var modeSel = 0;

  function openMode() {
    modeSel = bios.bootMode === 'UEFI' ? 0 : 1;
    show('mode');
    document.getElementById('modeStatus').textContent =
      'Current boot mode: ' + bios.bootMode + ';  Secure Boot: ' + (bios.secureBoot ? 'ON' : 'OFF');
    renderMode();
  }

  function renderMode() {
    var box = document.getElementById('modeBody');
    box.innerHTML = '';
    var opts = [
      { label: 'UEFI', note: 'Signed EFI boot, GPT partitions, Secure Boot capable' },
      { label: 'Legacy External Devices', note: 'BIOS compatibility mode, Secure Boot disabled' }
    ];
    opts.forEach(function (o, i) {
      var el = document.createElement('div');
      el.className = 'list-item' + (i === modeSel ? ' sel' : '');
      el.textContent = (bios.bootMode === o.label ? '(*) ' : '( ) ') + o.label + '   —   ' + o.note;
      el.addEventListener('click', function () { modeSel = i; applyMode(); });
      box.appendChild(el);
    });
    var hint = document.createElement('p');
    hint.className = 'muted';
    hint.textContent = 'Press [Enter] to apply the highlighted mode, [Esc] to cancel.';
    box.appendChild(hint);
  }

  function applyMode() {
    var next = modeSel === 0 ? 'UEFI' : 'Legacy';
    if (next === 'Legacy' && bios.secureBoot) {
      bios.secureBoot = false;
    }
    bios.bootMode = next;
    saveBios();
    show('menu');
    paintMenu();
  }

  /* ------------------------------------------------------------------ *
   * 10. SupportAssist OS Recovery
   * ------------------------------------------------------------------ */
  function openRecovery() {
    show('recovery');
    var box = document.getElementById('recoveryBody');
    var status = document.getElementById('recoveryStatus');
    box.innerHTML = '';
    status.textContent = 'Recovery environment starting…';
    var items = [
      { label: 'Repair Kali GNU/Linux installation', run: function () { bootKernel(true); } },
      { label: 'Run ePSA hardware diagnostics', run: openDiag },
      { label: 'Boot Windows 11 Pro', run: bootWindows },
      { label: 'Boot Kali GNU/Linux', run: openGrub },
      { label: 'Exit to boot menu', run: function () { show('menu'); paintMenu(); } }
    ];
    setTimeout(function () {
      if (current !== 'recovery') return;
      status.textContent = 'Recovery environment ready.';
      items.forEach(function (it) {
        var el = document.createElement('div');
        el.className = 'list-item';
        el.textContent = it.label;
        el.addEventListener('click', it.run);
        box.appendChild(el);
      });
    }, 1200);
  }

  /* ------------------------------------------------------------------ *
   * Keyboard + global controls
   * ------------------------------------------------------------------ */
  document.addEventListener('keydown', function (e) {
    var k = e.key;

    if (current === 'splash') {
      if (k === 'F2' || k === 'F12' || k === 'Enter' || k === ' ' || k === 'Escape') {
        e.preventDefault();
        postKey(k === 'F2' ? 'F2' : k === 'F12' ? 'F12' : 'Enter');
      }
      return;
    }

    if (current === 'menu') {
      if (k === 'ArrowDown' || k === 'ArrowUp') {
        e.preventDefault();
        var step = k === 'ArrowDown' ? 1 : -1;
        menuSel = (menuSel + step + menuItems.length) % menuItems.length;
        paintMenu();
      } else if (k === 'Enter' || k === ' ') {
        e.preventDefault();
        menuItems[menuSel].act();
      } else if (k === 'Escape') {
        e.preventDefault();
        openGrub();
      }
      return;
    }

    if (current === 'grub') {
      if (k === 'ArrowDown' || k === 'ArrowUp') {
        e.preventDefault();
        grubSel = (grubSel + (k === 'ArrowDown' ? 1 : -1) + grubEntries.length) % grubEntries.length;
        paintGrub();
      } else if (k === 'Enter' || k === ' ') {
        e.preventDefault();
        grubEntries[grubSel].act();
      } else if (k === 'Escape') {
        e.preventDefault();
        show('menu');
        paintMenu();
      }
      return;
    }

    if (current === 'win11') {
      if (k === 'Escape') {
        e.preventDefault();
        winBackToMenu();
      }
      return;
    }

    if (current === 'setup') {
      if (k === 'ArrowDown' || k === 'ArrowUp') {
        e.preventDefault();
        var rows = setupRows(SETUP_TABS[setupTab]).filter(function (r) { return !r.group; });
        setupRow = (setupRow + (k === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
        renderSetup();
      } else if (k === 'ArrowRight' || k === 'ArrowLeft') {
        e.preventDefault();
        setupTab = (setupTab + (k === 'ArrowRight' ? 1 : -1) + SETUP_TABS.length) % SETUP_TABS.length;
        setupRow = 0;
        renderSetup();
      } else if (k === 'Enter') {
        e.preventDefault();
        var list = setupRows(SETUP_TABS[setupTab]).filter(function (r) { return !r.group; });
        if (list[setupRow]) rowActivate(list[setupRow]);
      } else if (k === 'F10') {
        e.preventDefault();
        saveAndExit();
      } else if (k === 'F9') {
        e.preventDefault();
        loadDefaults();
      } else if (k === 'Escape') {
        e.preventDefault();
        discardAndExit();
      }
      return;
    }

    if (current === 'device') {
      if (k === 'ArrowDown' || k === 'ArrowUp') {
        e.preventDefault();
        deviceSel = (deviceSel + (k === 'ArrowDown' ? 1 : -1) + DEVICES.length) % DEVICES.length;
        renderDevice();
      } else if (k === 'Enter' || k === ' ') {
        e.preventDefault();
        DEVICES[deviceSel].on = !DEVICES[deviceSel].on;
        renderDevice();
      } else if (k === 'Escape') {
        e.preventDefault();
        if (draft) { setupTab = 1; show('setup'); renderSetup(); } else { show('menu'); paintMenu(); }
      }
      return;
    }

    if (current === 'flash') {
      if (flashing) return;
      if (k === 'ArrowDown' || k === 'ArrowUp') {
        e.preventDefault();
        flashSel = (flashSel + (k === 'ArrowDown' ? 1 : -1) + FLASH_FILES.length) % FLASH_FILES.length;
        renderFlash();
      } else if (k === 'Enter') {
        e.preventDefault();
        runFlash();
      } else if (k === 'Escape') {
        e.preventDefault();
        show('menu');
        paintMenu();
      }
      return;
    }

    if (current === 'mode') {
      if (k === 'ArrowDown' || k === 'ArrowUp') {
        e.preventDefault();
        modeSel = modeSel === 0 ? 1 : 0;
        renderMode();
      } else if (k === 'Enter') {
        e.preventDefault();
        applyMode();
      } else if (k === 'Escape') {
        e.preventDefault();
        show('menu');
        paintMenu();
      }
      return;
    }

    if (current === 'mebx') {
      if (k === 'Escape') {
        e.preventDefault();
        show('menu');
        paintMenu();
      }
      return;
    }

    if (current === 'diag' || current === 'recovery') {
      if (k === 'Escape') {
        e.preventDefault();
        clearInterval(diagTimer);
        show('menu');
        paintMenu();
      }
    }
  });

  document.getElementById('restart').addEventListener('click', function () { location.reload(); });
  document.getElementById('fullscreen').addEventListener('click', function () {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen();
  });
  document.getElementById('poweroff').addEventListener('click', function () {
    location.href = 'dell_precision_16s_simulator%20(1).html';
  });

  document.getElementById('winStart').addEventListener('click', function (e) {
    e.stopPropagation();
    document.getElementById('winMenu').classList.toggle('show');
  });
  document.getElementById('winMenu').addEventListener('click', function (e) { e.stopPropagation(); });
  document.getElementById('winDesk').addEventListener('click', function () {
    document.getElementById('winMenu').classList.remove('show');
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-win-power]'), function (el) {
    el.addEventListener('click', function (e) { e.stopPropagation(); winBackToMenu(); });
  });

  renderMenu();
})();
