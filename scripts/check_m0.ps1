param(
    [string]$Drive = "D:",
    [int]$MinFreeGB = 200,
    [int]$MinRamGB = 32,
    [int]$MinLogicalProcessors = 16,
    [string]$WorkDir = "D:/workspace/zsubera"
)

$ErrorActionPreference = "SilentlyContinue"
$results = New-Object System.Collections.ArrayList

function Add-Result {
    param([string]$Item, [string]$Status, [string]$Detail)
    [void]$results.Add([pscustomobject]@{ Item = $Item; Status = $Status; Detail = $Detail })
}

# OS
$os = Get-CimInstance Win32_OperatingSystem
if ($os) {
    $isWin11 = ($os.Caption -match "Windows 11") -or ([version]$os.Version -ge [version]"10.0.22000")
    Add-Result "Operating system" $(if ($isWin11) { "PASS" } else { "WARN" }) "$($os.Caption) $($os.Version)"
} else {
    Add-Result "Operating system" "WARN" "unable to query Win32_OperatingSystem"
}

# CPU
$cpus = Get-CimInstance Win32_Processor
if ($cpus) {
    $logical = ($cpus | Measure-Object -Property NumberOfLogicalProcessors -Sum).Sum
    $cpuName = ($cpus | Select-Object -First 1).Name
    if ($logical -ge $MinLogicalProcessors) {
        Add-Result "CPU logical processors" "PASS" "$logical ($cpuName)"
    } else {
        Add-Result "CPU logical processors" "WARN" "$logical (< $MinLogicalProcessors recommended) ($cpuName)"
    }
} else {
    Add-Result "CPU logical processors" "WARN" "unable to query Win32_Processor"
}

# RAM
$cs = Get-CimInstance Win32_ComputerSystem
if ($cs) {
    $ramGB = [math]::Round($cs.TotalPhysicalMemory / 1GB, 1)
    if ($ramGB -ge ($MinRamGB - 1.5)) {
        Add-Result "Physical memory" "PASS" "$ramGB GB"
    } elseif ($ramGB -ge 16) {
        Add-Result "Physical memory" "WARN" "$ramGB GB (< $MinRamGB GB recommended; linking may fail)"
    } else {
        Add-Result "Physical memory" "FAIL" "$ramGB GB (need at least 16 GB, $MinRamGB GB recommended)"
    }
} else {
    Add-Result "Physical memory" "WARN" "unable to query Win32_ComputerSystem"
}

# Disk free
$driveName = $Drive.TrimEnd(':')
$disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$($driveName):'"
if ($disk) {
    $freeGB = [math]::Round($disk.FreeSpace / 1GB, 1)
    if ($freeGB -ge $MinFreeGB) {
        Add-Result "Free disk $driveName" "PASS" "$freeGB GB"
    } elseif ($freeGB -ge 100) {
        Add-Result "Free disk $driveName" "WARN" "$freeGB GB (< $MinFreeGB GB target; build may run out of space)"
    } else {
        Add-Result "Free disk $driveName" "FAIL" "$freeGB GB (need at least 100 GB, $MinFreeGB GB recommended)"
    }
} else {
    Add-Result "Free disk $driveName" "FAIL" "drive $driveName not found"
}

# Long paths
$longPath = (Get-ItemProperty "HKLM:/SYSTEM/CurrentControlSet/Control/FileSystem" -Name LongPathsEnabled).LongPathsEnabled
if ($longPath -eq 1) {
    Add-Result "LongPathsEnabled" "PASS" "enabled"
} else {
    Add-Result "LongPathsEnabled" "WARN" "not enabled (needed for Chromium checkouts)"
}

# Visual Studio 2022 with C++ tools
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
if (Test-Path $vswhere) {
    $vsPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ($vsPath) {
        Add-Result "Visual Studio C++ tools" "PASS" "$vsPath"
    } else {
        Add-Result "Visual Studio C++ tools" "FAIL" "VS Installer found but no C++ desktop workload"
    }
} else {
    Add-Result "Visual Studio C++ tools" "FAIL" "vswhere.exe not found (install Visual Studio 2022 + Desktop development with C++)"
}

# Windows SDK
$sdkRoot = "C:/Program Files (x86)/Windows Kits/10/Include"
if (Test-Path $sdkRoot) {
    $sdk = Get-ChildItem $sdkRoot -Directory | Sort-Object Name -Descending | Select-Object -First 1
    Add-Result "Windows SDK" "PASS" $sdk.Name
} else {
    Add-Result "Windows SDK" "FAIL" "no Windows 10/11 SDK include directory found"
}

# Git / Rust are hard requirements; depot_tools comes before M0 build
foreach ($tool in @("git", "cargo", "rustc")) {
    $cmd = Get-Command $tool -ErrorAction SilentlyContinue
    if ($cmd) {
        Add-Result "Tool $tool" "PASS" $cmd.Source
    } else {
        Add-Result "Tool $tool" "FAIL" "not found on PATH"
    }
}
foreach ($tool in @("gclient", "gn", "autoninja")) {
    $cmd = Get-Command $tool -ErrorAction SilentlyContinue
    if ($cmd) {
        Add-Result "Tool $tool" "PASS" $cmd.Source
    } else {
        Add-Result "Tool $tool" "WARN" "not on PATH yet (install depot_tools before fetching Chromium)"
    }
}

# Work directory path length
if ($WorkDir.Length -gt 60) {
    Add-Result "Work directory path" "WARN" "$($WorkDir.Length) chars; keep it shorter to avoid SDK path issues"
} else {
    Add-Result "Work directory path" "PASS" "$WorkDir ($($WorkDir.Length) chars)"
}

$results | Format-Table -AutoSize -Wrap
Write-Host ""
$pass = @($results | Where-Object { $_.Status -eq "PASS" }).Count
$warn = @($results | Where-Object { $_.Status -eq "WARN" }).Count
$fail = @($results | Where-Object { $_.Status -eq "FAIL" }).Count
Write-Host "Summary: PASS=$pass WARN=$warn FAIL=$fail"

if ($fail -gt 0) {
    Write-Host "M0 machine is NOT ready. Fix FAIL items first."
    exit 1
} elseif ($warn -gt 0) {
    Write-Host "M0 machine is usable with warnings. Review WARN items before a full Chromium build."
    exit 0
} else {
    Write-Host "M0 machine looks ready."
    exit 0
}
