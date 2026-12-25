param(
  [string]$ApiBase = "http://127.0.0.1:3899",
  [string]$DataDir = "",
  [int]$ParentPid = 0
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName System.Net.Http

# Single-instance guard
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\AntigravityQuotaMonitorDesktopWidget", [ref]$createdNew)
if (-not $createdNew) {
  exit 0
}

if (-not $DataDir) {
  $DataDir = Join-Path $PSScriptRoot ".data"
}
try {
  if (-not (Test-Path $DataDir)) {
    New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
  }
} catch {}

$prefsFile = Join-Path $DataDir "widget-prefs.json"

function Load-Prefs {
  $defaults = [ordered]@{
    left    = $null
    top     = $null
    topmost = $true
    compact = $false
    opacity = 0.94
  }
  try {
    if (Test-Path $prefsFile) {
      $raw = Get-Content -Path $prefsFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($null -ne $raw.left) { $defaults.left = [double]$raw.left }
      if ($null -ne $raw.top) { $defaults.top = [double]$raw.top }
      if ($null -ne $raw.topmost) { $defaults.topmost = [bool]$raw.topmost }
      if ($null -ne $raw.compact) { $defaults.compact = [bool]$raw.compact }
      if ($null -ne $raw.opacity) {
        $op = [double]$raw.opacity
        if ($op -ge 0.45 -and $op -le 1.0) { $defaults.opacity = $op }
      }
    }
  } catch {}
  return $defaults
}

$script:Prefs = Load-Prefs

function Save-Prefs {
  try {
    $json = $script:Prefs | ConvertTo-Json -Depth 3
    [System.IO.File]::WriteAllText($prefsFile, $json, [System.Text.UTF8Encoding]::new($false))
  } catch {}
}

# HTTP Client (fast loopback, no proxy overhead)
$httpHandler = New-Object System.Net.Http.HttpClientHandler
$httpHandler.UseProxy = $false
$script:Http = New-Object System.Net.Http.HttpClient($httpHandler)
$script:Http.Timeout = [TimeSpan]::FromSeconds(3)

$xamlString = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="Antigravity 额度监控"
        Width="300"
        SizeToContent="Height"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        ResizeMode="NoResize"
        Topmost="True"
        ShowInTaskbar="False"
        FontFamily="Microsoft YaHei UI, Segoe UI, sans-serif">
  <Window.Resources>
    <Style x:Key="MiniBtn" TargetType="Button">
      <Setter Property="Background" Value="Transparent"/>
      <Setter Property="Foreground" Value="#94A3B8"/>
      <Setter Property="BorderThickness" Value="0"/>
      <Setter Property="Width" Value="22"/>
      <Setter Property="Height" Value="22"/>
      <Setter Property="FontSize" Value="12"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Bd" Background="{TemplateBinding Background}" CornerRadius="6">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="Bd" Property="Background" Value="#263349"/>
                <Setter Property="Foreground" Value="#F8FAFC"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>

  <Border x:Name="RootCard"
          Margin="10"
          CornerRadius="14"
          Background="#F00F172A"
          BorderBrush="#334155"
          BorderThickness="1"
          Padding="12,10,12,10">
    <Border.Effect>
      <DropShadowEffect Color="#000000" BlurRadius="16" ShadowDepth="4" Opacity="0.48"/>
    </Border.Effect>

    <StackPanel>
      <!-- Header / Drag Bar -->
      <Grid x:Name="HeaderBar" Background="Transparent" Cursor="SizeAll" Margin="0,0,0,8">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="Auto"/>
        </Grid.ColumnDefinitions>

        <StackPanel Grid.Column="0" Orientation="Horizontal" VerticalAlignment="Center">
          <Ellipse x:Name="StatusDot" Width="8" Height="8" Fill="#F59E0B" Margin="0,0,7,0"/>
          <TextBlock Text="额度监控" Foreground="#F1F5F9" FontWeight="SemiBold" FontSize="13" VerticalAlignment="Center"/>
          <Border x:Name="PlanPill" Background="#1E293B" CornerRadius="8" Padding="6,1,6,2" Margin="7,0,0,0" VerticalAlignment="Center">
            <TextBlock x:Name="PlanText" Text="--" Foreground="#38BDF8" FontSize="10" FontWeight="SemiBold"/>
          </Border>
        </StackPanel>

        <StackPanel Grid.Column="2" Orientation="Horizontal" VerticalAlignment="Center">
          <Button x:Name="PinBtn" Style="{StaticResource MiniBtn}" ToolTip="切换窗口置顶">
            <Path Data="M6,1 L10,1 L9.5,5 L12,7.5 L12,8.5 L8.5,8.5 L8.5,14 L7.5,14 L7.5,8.5 L4,8.5 L4,7.5 L6.5,5 Z"
                  Fill="{Binding Foreground, RelativeSource={RelativeSource AncestorType=Button}}"
                  Width="11" Height="11" Stretch="Uniform"/>
          </Button>
          <Button x:Name="CompactBtn" Style="{StaticResource MiniBtn}" Content="▾" ToolTip="切换精简 / 完整模式"/>
          <Button x:Name="RefreshBtn" Style="{StaticResource MiniBtn}" Content="↻" ToolTip="立即刷新"/>
          <Button x:Name="CloseBtn" Style="{StaticResource MiniBtn}" Content="✕" ToolTip="关闭桌面小组件"/>
        </StackPanel>
      </Grid>

      <!-- Summary Strip (Full mode only) -->
      <Grid x:Name="SummaryStrip" Margin="0,0,0,8">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="8"/>
          <ColumnDefinition Width="*"/>
        </Grid.ColumnDefinitions>

        <Border Grid.Column="0" Background="#162033" CornerRadius="8" Padding="8,6" BorderBrush="#263349" BorderThickness="1">
          <StackPanel>
            <TextBlock Text="最低剩余" Foreground="#94A3B8" FontSize="10"/>
            <TextBlock x:Name="LowestText" Text="--" Foreground="#10B981" FontSize="16" FontWeight="Bold" FontFamily="Consolas, Microsoft YaHei UI"/>
          </StackPanel>
        </Border>

        <Border Grid.Column="2" Background="#162033" CornerRadius="8" Padding="8,6" BorderBrush="#263349" BorderThickness="1">
          <StackPanel>
            <TextBlock Text="下次重置" Foreground="#94A3B8" FontSize="10"/>
            <TextBlock x:Name="NextResetText" Text="--" Foreground="#E2E8F0" FontSize="14" FontWeight="SemiBold" Margin="0,2,0,0" FontFamily="Consolas, Microsoft YaHei UI"/>
          </StackPanel>
        </Border>
      </Grid>

      <!-- Error / Notice Banner -->
      <Border x:Name="NoticeBanner" Visibility="Collapsed" Background="#3B1D24" BorderBrush="#7F1D1D" BorderThickness="1" CornerRadius="7" Padding="8,5" Margin="0,0,0,7">
        <TextBlock x:Name="NoticeText" Foreground="#FCA5A5" FontSize="11" TextWrapping="Wrap"/>
      </Border>

      <!-- Quota Pools List -->
      <StackPanel x:Name="PoolsPanel"/>

      <!-- Credits Strip -->
      <Border x:Name="CreditsBox" Visibility="Collapsed" Background="#162033" BorderBrush="#263349" BorderThickness="1" CornerRadius="8" Padding="8,6" Margin="0,6,0,0">
        <StackPanel x:Name="CreditsPanel"/>
      </Border>

      <!-- Footer -->
      <Grid x:Name="FooterBar" Margin="0,7,0,0">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="Auto"/>
        </Grid.ColumnDefinitions>
        <TextBlock x:Name="UpdatedText" Grid.Column="0" Text="正在连接..." Foreground="#64748B" FontSize="10" FontFamily="Consolas, Microsoft YaHei UI"/>
        <TextBlock Grid.Column="1" Text="拖动 · 右键设置" Foreground="#475569" FontSize="10"/>
      </Grid>
    </StackPanel>
  </Border>
</Window>
"@

$xmlReader = [System.Xml.XmlReader]::Create([System.IO.StringReader]::new($xamlString))
$window = [Windows.Markup.XamlReader]::Load($xmlReader)

$rootCard     = $window.FindName("RootCard")
$headerBar    = $window.FindName("HeaderBar")
$statusDot    = $window.FindName("StatusDot")
$planText     = $window.FindName("PlanText")
$pinBtn       = $window.FindName("PinBtn")
$compactBtn   = $window.FindName("CompactBtn")
$refreshBtn   = $window.FindName("RefreshBtn")
$closeBtn     = $window.FindName("CloseBtn")
$summaryStrip = $window.FindName("SummaryStrip")
$lowestText   = $window.FindName("LowestText")
$nextResetTxt = $window.FindName("NextResetText")
$noticeBanner = $window.FindName("NoticeBanner")
$noticeText   = $window.FindName("NoticeText")
$poolsPanel   = $window.FindName("PoolsPanel")
$creditsBox   = $window.FindName("CreditsBox")
$creditsPanel = $window.FindName("CreditsPanel")
$footerBar    = $window.FindName("FooterBar")
$updatedText  = $window.FindName("UpdatedText")

$brushConverter = New-Object System.Windows.Media.BrushConverter
function Get-Brush([string]$hex) {
  return $brushConverter.ConvertFromString($hex)
}

function Get-HealthHex($pct) {
  if ($null -eq $pct) { return "#38BDF8" }
  $v = [double]$pct
  if ($v -lt 20) { return "#EF4444" }
  if ($v -lt 50) { return "#F59E0B" }
  return "#10B981"
}

function Format-WindowTag([string]$w) {
  switch ($w) {
    "5h"      { return "5h" }
    "weekly"  { return "每周" }
    "daily"   { return "每日" }
    "monthly" { return "月度" }
    default   { return "滚动" }
  }
}

function Format-Countdown([string]$iso) {
  if (-not $iso) { return "--" }
  try {
    $target = [DateTimeOffset]::Parse($iso)
    $span = $target - [DateTimeOffset]::UtcNow
    if ($span.TotalSeconds -le 0) { return "即将重置" }
    if ($span.Days -gt 0) {
      return "{0}d {1}h {2}m" -f $span.Days, $span.Hours, $span.Minutes
    }
    if ($span.Hours -gt 0) {
      return "{0}h {1:D2}m {2:D2}s" -f $span.Hours, $span.Minutes, $span.Seconds
    }
    return "{0}m {1:D2}s" -f $span.Minutes, $span.Seconds
  } catch {
    return "--"
  }
}

function Format-ShortCountdown([string]$iso) {
  if (-not $iso) { return "--" }
  try {
    $target = [DateTimeOffset]::Parse($iso)
    $span = $target - [DateTimeOffset]::UtcNow
    if ($span.TotalSeconds -le 0) { return "重置中" }
    if ($span.Days -gt 0) { return "{0}d{1}h" -f $span.Days, $span.Hours }
    if ($span.Hours -gt 0) { return "{0}h{1:D2}m" -f $span.Hours, $span.Minutes }
    return "{0}m{1:D2}s" -f $span.Minutes, $span.Seconds
  } catch {
    return "--"
  }
}

function Reset-WindowPosition {
  $work = [System.Windows.SystemParameters]::WorkArea
  $window.Left = [Math]::Max($work.Left + 8, $work.Right - $window.Width - 18)
  $window.Top = $work.Top + 18
  $script:Prefs.left = $window.Left
  $script:Prefs.top = $window.Top
  Save-Prefs
}

function Apply-PrefsToWindow {
  $window.Topmost = [bool]$script:Prefs.topmost
  $window.Opacity = [double]$script:Prefs.opacity
  $pinBtn.Foreground = if ($script:Prefs.topmost) { Get-Brush "#38BDF8" } else { Get-Brush "#64748B" }

  if ($script:Prefs.compact) {
    $window.Width = 248
    $summaryStrip.Visibility = [System.Windows.Visibility]::Collapsed
    $footerBar.Visibility = [System.Windows.Visibility]::Collapsed
    $compactBtn.Content = "▴"
  } else {
    $window.Width = 304
    $summaryStrip.Visibility = [System.Windows.Visibility]::Visible
    $footerBar.Visibility = [System.Windows.Visibility]::Visible
    $compactBtn.Content = "▾"
  }
}

# Initial placement with virtual screen clamping
Apply-PrefsToWindow
$vLeft = [System.Windows.SystemParameters]::VirtualScreenLeft
$vTop  = [System.Windows.SystemParameters]::VirtualScreenTop
$vW    = [System.Windows.SystemParameters]::VirtualScreenWidth
$vH    = [System.Windows.SystemParameters]::VirtualScreenHeight

if ($null -ne $script:Prefs.left -and $null -ne $script:Prefs.top) {
  $clampedL = [Math]::Min([Math]::Max([double]$script:Prefs.left, $vLeft), $vLeft + $vW - 120)
  $clampedT = [Math]::Min([Math]::Max([double]$script:Prefs.top, $vTop), $vTop + $vH - 80)
  $window.Left = $clampedL
  $window.Top = $clampedT
} else {
  Reset-WindowPosition
}

$script:LatestData = $null
$script:CountdownBindings = @()

function Render-Dashboard($data) {
  $script:LatestData = $data
  $script:CountdownBindings = @()

  if ($null -eq $data) { return }

  if ($data.connected) {
    $statusDot.Fill = Get-Brush "#10B981"
  } else {
    $statusDot.Fill = Get-Brush "#EF4444"
  }

  if ($data.error) {
    $noticeText.Text = [string]$data.error
    $noticeBanner.Visibility = [System.Windows.Visibility]::Visible
  } else {
    $noticeBanner.Visibility = [System.Windows.Visibility]::Collapsed
  }

  if ($data.lastSuccessAt) {
    try {
      $dt = [DateTimeOffset]::Parse([string]$data.lastSuccessAt).ToLocalTime()
      $updatedText.Text = "实时同步 · " + $dt.ToString("HH:mm:ss")
    } catch {
      $updatedText.Text = "实时同步中"
    }
  } else {
    $updatedText.Text = "等待同步..."
  }

  $snap = $data.snapshot
  if ($null -eq $snap) { return }

  if ($snap.account -and $snap.account.planName) {
    $planText.Text = [string]$snap.account.planName
  }

  $low = $snap.summary.lowestRemainingPct
  if ($null -ne $low) {
    $lowestText.Text = ("{0:0.#}%" -f [double]$low)
    $lowestText.Foreground = Get-Brush (Get-HealthHex $low)
  } else {
    $lowestText.Text = "--"
  }

  $nextResetIso = [string]$snap.summary.nextResetTime
  $nextResetTxt.Text = if ($nextResetIso) { Format-Countdown $nextResetIso } else { "全部满额" }
  if ($nextResetIso) {
    $script:CountdownBindings += @{ Block = $nextResetTxt; Iso = $nextResetIso; Short = $false }
  }

  # Pools
  $poolsPanel.Children.Clear()
  $pools = @($snap.pools)
  if ($pools.Count -eq 0) {
    $empty = New-Object System.Windows.Controls.TextBlock
    $empty.Text = "暂未获取到模型额度数据"
    $empty.Foreground = Get-Brush "#64748B"
    $empty.FontSize = 11
    $empty.HorizontalAlignment = "Center"
    $empty.Margin = New-Object System.Windows.Thickness(0, 8, 0, 8)
    $poolsPanel.Children.Add($empty) | Out-Null
  } else {
    foreach ($pool in $pools) {
      $pct = $pool.remainingPct
      $pctNum = if ($null -ne $pct) { [Math]::Max(0, [Math]::Min(100, [double]$pct)) } else { 0 }
      $pctStr = if ($null -ne $pct) { "{0:0.#}%" -f $pctNum } else { "--" }
      $barBrush = Get-Brush (Get-HealthHex $pct)
      $resetIso = [string]$pool.resetTime

      if ($script:Prefs.compact) {
        # Compact single-row bar
        $row = New-Object System.Windows.Controls.Grid
        $row.Margin = New-Object System.Windows.Thickness(0, 0, 0, 5)
        $c1 = New-Object System.Windows.Controls.ColumnDefinition; $c1.Width = New-Object System.Windows.GridLength(1, [System.Windows.GridUnitType]::Star)
        $c2 = New-Object System.Windows.Controls.ColumnDefinition; $c2.Width = [System.Windows.GridLength]::Auto
        $c3 = New-Object System.Windows.Controls.ColumnDefinition; $c3.Width = [System.Windows.GridLength]::Auto
        $row.ColumnDefinitions.Add($c1)
        $row.ColumnDefinitions.Add($c2)
        $row.ColumnDefinitions.Add($c3)

        $stack = New-Object System.Windows.Controls.StackPanel
        $nameTb = New-Object System.Windows.Controls.TextBlock
        $nameTb.Text = [string]$pool.name
        $nameTb.Foreground = Get-Brush "#E2E8F0"
        $nameTb.FontSize = 11
        $nameTb.TextTrimming = "CharacterEllipsis"
        $stack.Children.Add($nameTb) | Out-Null

        $track = New-Object System.Windows.Controls.Border
        $track.Height = 4
        $track.CornerRadius = New-Object System.Windows.CornerRadius(2)
        $track.Background = Get-Brush "#263349"
        $track.Margin = New-Object System.Windows.Thickness(0, 3, 8, 0)
        $fill = New-Object System.Windows.Controls.Border
        $fill.Height = 4
        $fill.CornerRadius = New-Object System.Windows.CornerRadius(2)
        $fill.Background = $barBrush
        $fill.HorizontalAlignment = "Left"
        $fill.Width = [Math]::Max(2, [Math]::Round(120 * ($pctNum / 100.0)))
        $track.Child = $fill
        $stack.Children.Add($track) | Out-Null
        [System.Windows.Controls.Grid]::SetColumn($stack, 0)
        $row.Children.Add($stack) | Out-Null

        $pctTb = New-Object System.Windows.Controls.TextBlock
        $pctTb.Text = $pctStr
        $pctTb.Foreground = $barBrush
        $pctTb.FontSize = 11.5
        $pctTb.FontWeight = "Bold"
        $pctTb.FontFamily = New-Object System.Windows.Media.FontFamily("Consolas")
        $pctTb.VerticalAlignment = "Center"
        $pctTb.Margin = New-Object System.Windows.Thickness(4, 0, 6, 0)
        [System.Windows.Controls.Grid]::SetColumn($pctTb, 1)
        $row.Children.Add($pctTb) | Out-Null

        $cdTb = New-Object System.Windows.Controls.TextBlock
        $cdTb.Text = Format-ShortCountdown $resetIso
        $cdTb.Foreground = Get-Brush "#94A3B8"
        $cdTb.FontSize = 10
        $cdTb.FontFamily = New-Object System.Windows.Media.FontFamily("Consolas")
        $cdTb.VerticalAlignment = "Center"
        [System.Windows.Controls.Grid]::SetColumn($cdTb, 2)
        $row.Children.Add($cdTb) | Out-Null
        if ($resetIso) {
          $script:CountdownBindings += @{ Block = $cdTb; Iso = $resetIso; Short = $true }
        }

        $poolsPanel.Children.Add($row) | Out-Null
      } else {
        # Full pool card
        $card = New-Object System.Windows.Controls.Border
        $card.Background = Get-Brush "#162033"
        $card.BorderBrush = Get-Brush "#263349"
        $card.BorderThickness = New-Object System.Windows.Thickness(1)
        $card.CornerRadius = New-Object System.Windows.CornerRadius(9)
        $card.Padding = New-Object System.Windows.Thickness(9, 7, 9, 7)
        $card.Margin = New-Object System.Windows.Thickness(0, 0, 0, 6)

        $cardStack = New-Object System.Windows.Controls.StackPanel

        # Row 1: name + window tag + pct
        $topGrid = New-Object System.Windows.Controls.Grid
        $tc1 = New-Object System.Windows.Controls.ColumnDefinition; $tc1.Width = New-Object System.Windows.GridLength(1, [System.Windows.GridUnitType]::Star)
        $tc2 = New-Object System.Windows.Controls.ColumnDefinition; $tc2.Width = [System.Windows.GridLength]::Auto
        $topGrid.ColumnDefinitions.Add($tc1)
        $topGrid.ColumnDefinitions.Add($tc2)

        $titlePanel = New-Object System.Windows.Controls.StackPanel
        $titlePanel.Orientation = "Horizontal"
        $nameTb = New-Object System.Windows.Controls.TextBlock
        $nameTb.Text = [string]$pool.name
        $nameTb.Foreground = Get-Brush "#F1F5F9"
        $nameTb.FontWeight = "SemiBold"
        $nameTb.FontSize = 11.5
        $nameTb.MaxWidth = 152
        $nameTb.TextTrimming = "CharacterEllipsis"
        $titlePanel.Children.Add($nameTb) | Out-Null

        $winPill = New-Object System.Windows.Controls.Border
        $winPill.Background = Get-Brush "#0F172A"
        $winPill.CornerRadius = New-Object System.Windows.CornerRadius(5)
        $winPill.Padding = New-Object System.Windows.Thickness(5, 1, 5, 1)
        $winPill.Margin = New-Object System.Windows.Thickness(5, 0, 0, 0)
        $winTb = New-Object System.Windows.Controls.TextBlock
        $winTb.Text = Format-WindowTag ([string]$pool.windowType)
        $winTb.Foreground = Get-Brush "#94A3B8"
        $winTb.FontSize = 9.5
        $winPill.Child = $winTb
        $titlePanel.Children.Add($winPill) | Out-Null
        [System.Windows.Controls.Grid]::SetColumn($titlePanel, 0)
        $topGrid.Children.Add($titlePanel) | Out-Null

        $rightPanel = New-Object System.Windows.Controls.StackPanel
        $rightPanel.Orientation = "Horizontal"

        if ($pool.analytics -and $pool.analytics.lastDeltaPct -and [Math]::Abs([double]$pool.analytics.lastDeltaPct) -ge 0.1) {
          $d = [double]$pool.analytics.lastDeltaPct
          $deltaTb = New-Object System.Windows.Controls.TextBlock
          $deltaTb.Text = if ($d -gt 0) { "+{0:0.#}%" -f $d } else { "{0:0.#}%" -f $d }
          $deltaTb.Foreground = if ($d -gt 0) { Get-Brush "#10B981" } else { Get-Brush "#F59E0B" }
          $deltaTb.FontSize = 10
          $deltaTb.FontWeight = "SemiBold"
          $deltaTb.FontFamily = New-Object System.Windows.Media.FontFamily("Consolas")
          $deltaTb.VerticalAlignment = "Center"
          $deltaTb.Margin = New-Object System.Windows.Thickness(0, 0, 5, 0)
          $rightPanel.Children.Add($deltaTb) | Out-Null
        }

        $pctTb = New-Object System.Windows.Controls.TextBlock
        $pctTb.Text = $pctStr
        $pctTb.Foreground = $barBrush
        $pctTb.FontSize = 12.5
        $pctTb.FontWeight = "Bold"
        $pctTb.FontFamily = New-Object System.Windows.Media.FontFamily("Consolas")
        $rightPanel.Children.Add($pctTb) | Out-Null

        [System.Windows.Controls.Grid]::SetColumn($rightPanel, 1)
        $topGrid.Children.Add($rightPanel) | Out-Null
        $cardStack.Children.Add($topGrid) | Out-Null

        # Row 2: progress bar
        $track = New-Object System.Windows.Controls.Border
        $track.Height = 5
        $track.CornerRadius = New-Object System.Windows.CornerRadius(2.5)
        $track.Background = Get-Brush "#0F172A"
        $track.Margin = New-Object System.Windows.Thickness(0, 5, 0, 4)
        $fill = New-Object System.Windows.Controls.Border
        $fill.Height = 5
        $fill.CornerRadius = New-Object System.Windows.CornerRadius(2.5)
        $fill.Background = $barBrush
        $fill.HorizontalAlignment = "Left"
        $fill.Width = [Math]::Max(3, [Math]::Round(236 * ($pctNum / 100.0)))
        $track.Child = $fill
        $cardStack.Children.Add($track) | Out-Null

        # Row 3: reset countdown & burn rate
        $metaGrid = New-Object System.Windows.Controls.Grid
        $mc1 = New-Object System.Windows.Controls.ColumnDefinition; $mc1.Width = New-Object System.Windows.GridLength(1, [System.Windows.GridUnitType]::Star)
        $mc2 = New-Object System.Windows.Controls.ColumnDefinition; $mc2.Width = [System.Windows.GridLength]::Auto
        $metaGrid.ColumnDefinitions.Add($mc1)
        $metaGrid.ColumnDefinitions.Add($mc2)

        $cdTb = New-Object System.Windows.Controls.TextBlock
        $cdTb.Text = if ($resetIso) { "重置 " + (Format-Countdown $resetIso) } else { "重置时间未知" }
        $cdTb.Foreground = Get-Brush "#94A3B8"
        $cdTb.FontSize = 10
        $cdTb.FontFamily = New-Object System.Windows.Media.FontFamily("Consolas")
        [System.Windows.Controls.Grid]::SetColumn($cdTb, 0)
        $metaGrid.Children.Add($cdTb) | Out-Null
        if ($resetIso) {
          $script:CountdownBindings += @{ Block = $cdTb; Iso = $resetIso; Short = $false; Prefix = "重置 " }
        }

        if ($pool.analytics -and $pool.analytics.burnRatePerHour) {
          $burnTb = New-Object System.Windows.Controls.TextBlock
          $burnTb.Text = ("~{0:0.#}%/h" -f [double]$pool.analytics.burnRatePerHour)
          $burnTb.Foreground = if ($pool.analytics.willExhaustBeforeReset) { Get-Brush "#EF4444" } else { Get-Brush "#64748B" }
          $burnTb.FontSize = 10
          $burnTb.FontFamily = New-Object System.Windows.Media.FontFamily("Consolas")
          [System.Windows.Controls.Grid]::SetColumn($burnTb, 1)
          $metaGrid.Children.Add($burnTb) | Out-Null
        } elseif ($pool.modelCount -gt 1) {
          $cntTb = New-Object System.Windows.Controls.TextBlock
          $cntTb.Text = ("{0} 个模型" -f $pool.modelCount)
          $cntTb.Foreground = Get-Brush "#64748B"
          $cntTb.FontSize = 10
          [System.Windows.Controls.Grid]::SetColumn($cntTb, 1)
          $metaGrid.Children.Add($cntTb) | Out-Null
        }

        $cardStack.Children.Add($metaGrid) | Out-Null
        $card.Child = $cardStack
        $poolsPanel.Children.Add($card) | Out-Null
      }
    }
  }

  # Credits
  $creditsPanel.Children.Clear()
  $creditRows = @()
  if ($snap.credits) {
    if ($snap.credits.prompt -and $null -ne $snap.credits.prompt.available) {
      $creditRows += @{ Name = "Prompt Credits"; Val = ("{0:N0}" -f [double]$snap.credits.prompt.available) }
    }
    if ($snap.credits.flow -and $null -ne $snap.credits.flow.available) {
      $creditRows += @{ Name = "Flow Credits"; Val = ("{0:N0}" -f [double]$snap.credits.flow.available) }
    }
    if ($snap.credits.ai -and $null -ne $snap.credits.ai.available) {
      $creditRows += @{ Name = "AI Credits"; Val = ("{0:N0}" -f [double]$snap.credits.ai.available) }
    }
  }

  if (-not $script:Prefs.compact -and $creditRows.Count -gt 0) {
    $creditsBox.Visibility = [System.Windows.Visibility]::Visible
    foreach ($cr in $creditRows) {
      $g = New-Object System.Windows.Controls.Grid
      $g.Margin = New-Object System.Windows.Thickness(0, 1, 0, 1)
      $g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition))
      $gc2 = New-Object System.Windows.Controls.ColumnDefinition; $gc2.Width = [System.Windows.GridLength]::Auto
      $g.ColumnDefinitions.Add($gc2)
      $l = New-Object System.Windows.Controls.TextBlock
      $l.Text = $cr.Name; $l.Foreground = Get-Brush "#94A3B8"; $l.FontSize = 10.5
      [System.Windows.Controls.Grid]::SetColumn($l, 0); $g.Children.Add($l) | Out-Null
      $r = New-Object System.Windows.Controls.TextBlock
      $r.Text = $cr.Val; $r.Foreground = Get-Brush "#38BDF8"; $r.FontSize = 11; $r.FontWeight = "SemiBold"; $r.FontFamily = New-Object System.Windows.Media.FontFamily("Consolas")
      [System.Windows.Controls.Grid]::SetColumn($r, 1); $g.Children.Add($r) | Out-Null
      $creditsPanel.Children.Add($g) | Out-Null
    }
  } else {
    $creditsBox.Visibility = [System.Windows.Visibility]::Collapsed
  }
}

$script:PendingTask = $null

function Request-Quota([bool]$forceRefresh) {
  if ($null -ne $script:PendingTask -and -not $script:PendingTask.IsCompleted) { return }
  try {
    if ($forceRefresh) {
      $content = New-Object System.Net.Http.StringContent("{}", [System.Text.Encoding]::UTF8, "application/json")
      $script:PendingTask = $script:Http.PostAsync("$ApiBase/api/refresh", $content)
    } else {
      $script:PendingTask = $script:Http.GetAsync("$ApiBase/api/quota")
    }
  } catch {}
}

function Process-PendingQuota {
  if ($null -eq $script:PendingTask -or -not $script:PendingTask.IsCompleted) { return }
  $task = $script:PendingTask
  $script:PendingTask = $null
  try {
    if ($task.Status -eq [System.Threading.Tasks.TaskStatus]::RanToCompletion) {
      $resp = $task.Result
      if ($resp.IsSuccessStatusCode) {
        $text = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        $data = $text | ConvertFrom-Json
        Render-Dashboard $data
      }
      $resp.Dispose()
    } else {
      $statusDot.Fill = Get-Brush "#EF4444"
      $updatedText.Text = "服务未响应，重连中..."
    }
  } catch {
    $statusDot.Fill = Get-Brush "#EF4444"
  }
}

# Context menu
$ctxMenu = New-Object System.Windows.Controls.ContextMenu

$miRefresh = New-Object System.Windows.Controls.MenuItem; $miRefresh.Header = "立即刷新"
$miRefresh.Add_Click({ Request-Quota $true })
$ctxMenu.Items.Add($miRefresh) | Out-Null

$miCompact = New-Object System.Windows.Controls.MenuItem; $miCompact.Header = "切换精简 / 完整模式"
$miCompact.Add_Click({
  $script:Prefs.compact = -not $script:Prefs.compact
  Apply-PrefsToWindow
  Save-Prefs
  if ($script:LatestData) { Render-Dashboard $script:LatestData }
})
$ctxMenu.Items.Add($miCompact) | Out-Null

$miPin = New-Object System.Windows.Controls.MenuItem; $miPin.Header = "窗口始终置顶"; $miPin.IsCheckable = $true; $miPin.IsChecked = [bool]$script:Prefs.topmost
$miPin.Add_Click({
  $script:Prefs.topmost = [bool]$miPin.IsChecked
  Apply-PrefsToWindow
  Save-Prefs
})
$ctxMenu.Items.Add($miPin) | Out-Null

$miOpacity = New-Object System.Windows.Controls.MenuItem; $miOpacity.Header = "透明度"
foreach ($pair in @(@("100% 不透明", 1.0), @("94% 默认", 0.94), @("84% 半透明", 0.84), @("72% 轻透", 0.72))) {
  $sub = New-Object System.Windows.Controls.MenuItem
  $sub.Header = $pair[0]
  $sub.Tag = [double]$pair[1]
  $sub.Add_Click({
    param($s, $e)
    $script:Prefs.opacity = [double]$s.Tag
    Apply-PrefsToWindow
    Save-Prefs
  })
  $miOpacity.Items.Add($sub) | Out-Null
}
$ctxMenu.Items.Add($miOpacity) | Out-Null

$miReset = New-Object System.Windows.Controls.MenuItem; $miReset.Header = "重置到右上角"
$miReset.Add_Click({ Reset-WindowPosition })
$ctxMenu.Items.Add($miReset) | Out-Null

$ctxMenu.Items.Add((New-Object System.Windows.Controls.Separator)) | Out-Null

$miClose = New-Object System.Windows.Controls.MenuItem; $miClose.Header = "关闭桌面小组件"
$miClose.Add_Click({ $window.Close() })
$ctxMenu.Items.Add($miClose) | Out-Null

$rootCard.ContextMenu = $ctxMenu

# Dragging anywhere on the card (except buttons)
$rootCard.Add_MouseLeftButtonDown({
  param($s, $e)
  if ($e.ClickCount -eq 2) {
    $script:Prefs.compact = -not $script:Prefs.compact
    Apply-PrefsToWindow
    Save-Prefs
    if ($script:LatestData) { Render-Dashboard $script:LatestData }
    return
  }
  try {
    $window.DragMove()
    $script:Prefs.left = $window.Left
    $script:Prefs.top = $window.Top
    Save-Prefs
  } catch {}
})

# Header buttons
$pinBtn.Add_Click({
  $script:Prefs.topmost = -not $script:Prefs.topmost
  $miPin.IsChecked = [bool]$script:Prefs.topmost
  Apply-PrefsToWindow
  Save-Prefs
})

$compactBtn.Add_Click({
  $script:Prefs.compact = -not $script:Prefs.compact
  Apply-PrefsToWindow
  Save-Prefs
  if ($script:LatestData) { Render-Dashboard $script:LatestData }
})

$refreshBtn.Add_Click({ Request-Quota $true })
$closeBtn.Add_Click({ $window.Close() })

# Timers: 250ms async completion pump + 1s countdown tick + 3s live poll + parent watchdog
$script:TickCount = 0
$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(250)
$timer.Add_Tick({
  Process-PendingQuota
  $script:TickCount += 1

  # Every 1s: tick countdowns smoothly
  if (($script:TickCount % 4) -eq 0) {
    foreach ($b in $script:CountdownBindings) {
      $val = if ($b.Short) { Format-ShortCountdown $b.Iso } else { Format-Countdown $b.Iso }
      $prefix = if ($b.ContainsKey("Prefix")) { $b.Prefix } else { "" }
      $b.Block.Text = $prefix + $val
    }
  }

  # Every 3s: pull latest snapshot from local sidecar
  if (($script:TickCount % 12) -eq 0) {
    Request-Quota $false
  }

  # Every 4s: exit cleanly if parent sidecar stopped
  if ($ParentPid -gt 0 -and ($script:TickCount % 16) -eq 0) {
    $parentAlive = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
    if ($null -eq $parentAlive) {
      $window.Close()
    }
  }
})

$window.Add_Loaded({
  Request-Quota $false
  $timer.Start()
})

$window.Add_Closed({
  $timer.Stop()
  try { $script:Http.Dispose() } catch {}
  try { $mutex.ReleaseMutex(); $mutex.Dispose() } catch {}
})

$window.ShowDialog() | Out-Null
